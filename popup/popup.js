import { accentColorHex, icon } from '../shared/brand.js';
import {
  BUILTIN_PROFILE_IDS,
  findExactAutoSwitchRule,
  formatProxyEndpoint,
  formatProxyScheme,
  getDefaultFixedProfileId,
  getFixedProfiles,
  getProfileById,
} from '../shared/proxy.js';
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
      { type: 'ps:overlay-resize', height, theme: currentTheme },
      '*'
    );
  });
}

if (VIEW_MODE === 'overlay') {
  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return;
    const data = event.data;
    if (!data || data.type !== 'ps:overlay-viewport') return;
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
  scope: 'domain-suffix', // 'domain-suffix' | 'domain' | 'cidr'
  lastSiteHost: null,
  globalPickerOpen: false,
  globalQuery: '',
  sitePickerOpen: false,
  siteQuery: '',
  subhostPickerHost: null,
  subhostQuery: '',
  expandedSubHosts: null,
  tab: null,
  site: null,
  subHosts: [],
  config: null,
  syncStatus: null,
  proxyControlLevel: 'controllable_by_this_extension',
  lastProxyError: '',
  toast: null,
  toastTimer: null,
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
        reject(new Error(chrome.runtime.lastError.message || 'Extension messaging failed'));
        return;
      }
      if (!response?.ok) {
        reject(new Error(response?.error || 'Request failed'));
        return;
      }
      resolve(response.data);
    });
  });
}

function currentPrefs() {
  return (
    state.config?.prefs || {
      autoReloadOnRuleChange: true,
      defaultMatchType: 'domain-suffix',
      themeOverride: 'sync',
      accentIndex: 0,
      languageOverride: 'sync',
    }
  );
}

function currentLang() {
  const uiLang = chrome?.i18n?.getUILanguage ? chrome.i18n.getUILanguage() : navigator.language;
  return resolveLanguage(currentPrefs().languageOverride, uiLang);
}

function applyThemeAndAccent() {
  const prefs = currentPrefs();
  let isDark = false;
  if (prefs.themeOverride === 'dark') {
    isDark = true;
  } else if (prefs.themeOverride === 'light') {
    isDark = false;
  } else {
    isDark = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ?? false;
  }
  document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
  const accent = Number.isInteger(prefs.accentIndex) ? prefs.accentIndex : 0;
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

function scopePatternForSite(site) {
  if (!site) return '';
  if (site.isIp || state.scope === 'cidr') return site.host;
  if (state.scope === 'domain') return site.host;
  return site.rootDomain || site.host;
}

function syncDefaultScopeForSite(site, forceSync = false) {
  if (!site) return;
  if (site.isIp) {
    state.scope = 'cidr';
    return;
  }
  if (state.scope === 'cidr') {
    state.scope = currentPrefs().defaultMatchType === 'domain' ? 'domain' : 'domain-suffix';
  }
  if (forceSync) {
    const exactHostRule = findExactAutoSwitchRule(state.config, 'domain', site.host);
    const exactRootRule = findExactAutoSwitchRule(state.config, 'domain-suffix', site.rootDomain);
    if (exactHostRule && !exactRootRule) {
      state.scope = 'domain';
    } else if (exactRootRule) {
      state.scope = 'domain-suffix';
    } else {
      state.scope = currentPrefs().defaultMatchType === 'domain' ? 'domain' : 'domain-suffix';
    }
  }
}

async function refreshState(preserveState = true) {
  state.loading = !state.config;
  if (!preserveState) {
    render();
  }
  try {
    const payload = TARGET_TAB_ID !== null ? { tabId: TARGET_TAB_ID } : {};
    const res = await sendMessage('get_state', payload);
    state.tab = res.tab || null;
    state.site = res.site || null;
    state.subHosts = res.subHosts || [];
    state.config = res.config || null;
    state.syncStatus = res.syncStatus || null;
    state.proxyControlLevel = res.proxyControlLevel || 'controllable_by_this_extension';
    state.lastProxyError = res.lastProxyError || '';

    const nextHost = state.site?.host || null;
    const siteChanged = nextHost !== state.lastSiteHost;
    if (!preserveState || siteChanged) {
      state.globalPickerOpen = false;
      state.globalQuery = '';
      state.sitePickerOpen = false;
      state.siteQuery = '';
      state.subhostPickerHost = null;
      state.subhostQuery = '';
    }
    syncDefaultScopeForSite(state.site, !preserveState || siteChanged);
    state.lastSiteHost = nextHost;

    if (
      state.subhostPickerHost &&
      !state.subHosts.some((item) => item.host === state.subhostPickerHost)
    ) {
      state.subhostPickerHost = null;
      state.subhostQuery = '';
    }
    if (state.expandedSubHosts === null) {
      state.expandedSubHosts = state.subHosts.length > 0;
    }
  } catch (error) {
    showToast(`${t(currentLang(), 'toastErrorPrefix')}${error?.message || error}`, true);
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
      reloadIfEnabled && currentPrefs().autoReloadOnRuleChange && state.tab?.inspectable
    );
    const reloadPayload = TARGET_TAB_ID !== null ? { tabId: TARGET_TAB_ID } : {};

    if (VIEW_MODE === 'overlay' && shouldReload) {
      await refreshState(true);
      if (toastText) {
        showToast(toastText);
        await new Promise((resolve) => setTimeout(resolve, 260));
      }
      await sendMessage('reload_active_tab', reloadPayload).catch(() => {});
      return;
    }

    if (shouldReload) {
      await sendMessage('reload_active_tab', reloadPayload).catch(() => {});
    }
    await refreshState(true);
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
    system: { cls: 'is-system', key: 'verdictSystem' },
    reject: { cls: 'is-reject', key: 'verdictReject' },
    pac: { cls: 'is-pac', key: 'verdictPac' },
  };
  const info = map[verdict] || map.direct;
  return `<span class="verdict-pill ${info.cls}"><span class="vdot"></span>${esc(t(lang, info.key))}</span>`;
}

function layerLabel(lang, layer) {
  const map = {
    global_mode: 'layerGlobalMode',
    custom_rule: 'layerCustomRule',
    rule_list: 'layerRuleList',
    auto_default: 'layerAutoDefault',
    bypass: 'layerBypass',
  };
  const key = map[layer];
  return key ? t(lang, key) : '';
}

function layerBadgeClass(layer) {
  switch (layer) {
    case 'custom_rule':
      return 'is-app-site';
    case 'rule_list':
      return 'is-pinned';
    case 'bypass':
      return 'is-global-site';
    default:
      return 'is-subscription';
  }
}

function profileDisplayName(lang, profileId) {
  if (profileId === BUILTIN_PROFILE_IDS.DIRECT) return t(lang, 'quickDirect');
  if (profileId === BUILTIN_PROFILE_IDS.SYSTEM) return t(lang, 'modeSystem');
  if (profileId === BUILTIN_PROFILE_IDS.AUTO_SWITCH) return t(lang, 'modeAuto');
  if (profileId === BUILTIN_PROFILE_IDS.REJECT) return t(lang, 'quickReject');
  const p = getProfileById(state.config, profileId);
  return p ? p.name : profileId;
}

function renderProfileListHtml({
  lang,
  profiles,
  query,
  action,
  selectedProfileId = null,
  activeProfileId = null,
  extraDataset = '',
  includePac = false,
}) {
  const q = String(query || '').trim().toLowerCase();
  const pool = includePac ? profiles : profiles.filter((p) => p.kind === 'fixed');
  const filtered = pool.filter((p) => {
    if (!q) return true;
    const ep = formatProxyEndpoint(p).toLowerCase();
    const scheme = p.kind === 'pac' ? 'pac' : String(p.scheme || '').toLowerCase();
    return p.name.toLowerCase().includes(q) || ep.includes(q) || scheme.includes(q);
  });

  const fixed = filtered.filter((p) => p.kind === 'fixed');
  const pacs = filtered.filter((p) => p.kind === 'pac');
  const sections = [];

  const renderRow = (p) => {
    const selected = selectedProfileId === p.id;
    const isCurrent = !selected && activeProfileId === p.id;
    const endpoint = formatProxyEndpoint(p);
    const protoBadge = p.kind === 'pac' ? 'PAC' : formatProxyScheme(p.scheme);
    const dotColor = accentColorHex(p.colorIndex ?? 0);
    return `
      <button type="button"
        class="node-option ${selected ? 'is-selected' : ''}"
        role="option"
        aria-selected="${selected}"
        data-action="${esc(action)}"
        data-profile-id="${esc(p.id)}"
        ${extraDataset}
        ${state.busy ? 'disabled' : ''}>
        <span class="node-option-left">
          <span class="node-option-check">${selected ? icon('check') : `<span class="profile-color-dot" style="background:${esc(dotColor)}"></span>`}</span>
          <span class="node-option-copy">
            <span class="node-option-name truncate" title="${esc(p.name)}">${esc(p.name)}</span>
            ${endpoint ? `<span class="node-option-sub mono truncate" title="${esc(endpoint)}">${esc(endpoint)}</span>` : ''}
          </span>
        </span>
        <span class="node-option-right">
          ${isCurrent ? `<span class="node-current-tag">${esc(t(lang, 'profileCurrentTag'))}</span>` : ''}
          <span class="node-meta-tag">${esc(protoBadge)}</span>
        </span>
      </button>
    `;
  };

  if (fixed.length > 0) {
    if (includePac && pacs.length > 0) {
      sections.push(`<div class="node-section-label">${esc(t(lang, 'profileSectionFixed'))}</div>`);
    }
    sections.push(fixed.map(renderRow).join(''));
  }

  if (pacs.length > 0) {
    sections.push(`<div class="node-section-label">${esc(t(lang, 'profileSectionPac'))}</div>`);
    sections.push(pacs.map(renderRow).join(''));
  }

  if (sections.length === 0) {
    const emptyMsg = pool.length === 0 ? t(lang, 'noFixedProfilesHint') : t(lang, 'profileNoMatch');
    sections.push(`<div class="picker-empty">${esc(emptyMsg)}</div>`);
  }

  return sections.join('');
}

function renderGlobalModePanel(lang) {
  const config = state.config;
  if (!config) return '';
  const activeId = config.activeProfileId;
  const allProfiles = config.profiles || [];
  const customActive =
    activeId !== BUILTIN_PROFILE_IDS.DIRECT &&
    activeId !== BUILTIN_PROFILE_IDS.SYSTEM &&
    activeId !== BUILTIN_PROFILE_IDS.AUTO_SWITCH
      ? getProfileById(config, activeId)
      : null;

  const isDirect = activeId === BUILTIN_PROFILE_IDS.DIRECT;
  const isSystem = activeId === BUILTIN_PROFILE_IDS.SYSTEM;
  const isAuto = activeId === BUILTIN_PROFILE_IDS.AUTO_SWITCH;
  const isCustom = Boolean(customActive);
  const firstProfileId = allProfiles[0]?.id || '';

  return `
    <section class="panel mode-panel">
      <div class="access-grid" role="group" aria-label="${esc(t(lang, 'globalModeLabel'))}">
        <button type="button"
          class="access-btn is-direct ${isDirect ? 'is-active' : ''}"
          data-action="set-global-mode"
          data-profile-id="${BUILTIN_PROFILE_IDS.DIRECT}"
          ${state.busy ? 'disabled' : ''}>
          ${esc(t(lang, 'modeDirect'))}
        </button>
        <button type="button"
          class="access-btn ${isSystem ? 'is-active' : ''}"
          data-action="set-global-mode"
          data-profile-id="${BUILTIN_PROFILE_IDS.SYSTEM}"
          ${state.busy ? 'disabled' : ''}>
          ${esc(t(lang, 'modeSystem'))}
        </button>
        <button type="button"
          class="access-btn is-proxy ${isAuto ? 'is-active' : ''}"
          data-action="set-global-mode"
          data-profile-id="${BUILTIN_PROFILE_IDS.AUTO_SWITCH}"
          ${state.busy ? 'disabled' : ''}>
          ${esc(t(lang, 'modeAuto'))}
        </button>
        <button type="button"
          class="access-btn is-proxy ${isCustom ? 'is-active' : ''}"
          data-action="${allProfiles.length === 0 ? 'open-options-profiles' : isCustom || allProfiles.length > 1 ? 'toggle-global-picker' : 'set-global-mode'}"
          ${firstProfileId ? `data-profile-id="${esc(firstProfileId)}"` : ''}
          ${state.busy ? 'disabled' : ''}>
          ${esc(customActive?.kind === 'pac' ? t(lang, 'modePac') : t(lang, 'modeProxy'))}
        </button>
      </div>

      ${
        isCustom || state.globalPickerOpen
          ? `<div class="node-selector">
              <button type="button"
                class="node-trigger ${isCustom ? 'is-custom' : ''} ${state.globalPickerOpen ? 'is-open' : ''}"
                data-action="toggle-global-picker"
                aria-expanded="${state.globalPickerOpen}">
                <span class="node-trigger-left">
                  <span class="node-trigger-label">${esc(t(lang, 'globalProxyLabel'))}</span>
                  ${customActive ? `<span class="node-custom-pill">${esc(customActive.kind === 'pac' ? 'PAC' : formatProxyScheme(customActive.scheme))}</span>` : ''}
                </span>
                <span class="node-trigger-right">
                  ${
                    customActive
                      ? `<span class="node-trigger-name truncate" title="${esc(`${customActive.name} · ${formatProxyEndpoint(customActive)}`)}">${esc(customActive.name)}</span>`
                      : `<span class="node-trigger-placeholder truncate">${esc(t(lang, 'chooseProfilePlaceholder'))}</span>`
                  }
                  <span class="collapse-chevron">${icon('chevron')}</span>
                </span>
              </button>
              ${
                state.globalPickerOpen
                  ? `<div class="node-picker">
                      <div class="picker-head">
                        <span class="picker-scope-hint truncate">${esc(t(lang, 'profilePickerGlobalHint'))}</span>
                        <button type="button" class="picker-tool-btn" data-action="open-options-profiles">
                          ${icon('plus')}
                          <span>${esc(t(lang, 'addProfileQuickBtn'))}</span>
                        </button>
                      </div>
                      ${
                        allProfiles.length > 4
                          ? `<div class="picker-search-wrap">
                              ${icon('search')}
                              <input type="search"
                                class="picker-search-input"
                                data-global-search
                                placeholder="${esc(t(lang, 'profileSearchPlaceholder'))}"
                                value="${esc(state.globalQuery)}"
                                autocomplete="off"
                                spellcheck="false" />
                            </div>`
                          : ''
                      }
                      <div class="node-picker-list" data-global-picker-list role="listbox">
                        ${renderProfileListHtml({
                          lang,
                          profiles: allProfiles,
                          query: state.globalQuery,
                          action: 'set-global-mode',
                          selectedProfileId: customActive?.id || null,
                          includePac: true,
                        })}
                      </div>
                    </div>`
                  : ''
              }
            </div>`
          : ''
      }
    </section>
  `;
}

function renderFailurePrompt(lang, site, fixedProfiles) {
  const mainError = state.tab?.mainError;
  const failedSet = new Set(state.tab?.failedHosts || []);
  const mainFailed = Boolean(
    (mainError && mainError.host === site.host) || failedSet.has(site.host)
  );
  const isBlocked = site.verdict === 'reject';
  if (!mainFailed && !isBlocked) return '';

  const defaultProxyId = getDefaultFixedProfileId(state.config);
  const hasProxies = fixedProfiles.length > 0;

  let hintKey = 'failDirectHint';
  let primaryAction = !defaultProxyId && hasProxies ? 'open-site-picker' : 'apply-site-rule';
  let primaryLabel = !defaultProxyId && hasProxies ? t(lang, 'chooseProfile') : t(lang, 'switchToProxy');
  let primaryProfileId = defaultProxyId || '';
  let primaryDisabled = (!defaultProxyId && !hasProxies) || state.busy;
  let secondaryAction = defaultProxyId && fixedProfiles.length > 1 ? 'open-site-picker' : null;
  let secondaryLabel = secondaryAction ? t(lang, 'chooseProfile') : null;
  let secondaryProfileId = '';

  if (isBlocked) {
    hintKey = 'failRejectHint';
    secondaryAction = 'apply-site-rule';
    secondaryLabel = t(lang, 'switchToDirect');
    secondaryProfileId = BUILTIN_PROFILE_IDS.DIRECT;
  } else if (site.verdict === 'system') {
    hintKey = 'failSystemHint';
    secondaryAction = 'apply-site-rule';
    secondaryLabel = t(lang, 'switchToDirect');
    secondaryProfileId = BUILTIN_PROFILE_IDS.DIRECT;
  } else if (site.verdict === 'proxy') {
    hintKey = 'failProxyHint';
    if (fixedProfiles.length > 1) {
      primaryAction = 'open-site-picker';
      primaryLabel = t(lang, 'changeProfile');
      primaryProfileId = '';
      primaryDisabled = state.busy;
      secondaryAction = 'apply-site-rule';
      secondaryLabel = t(lang, 'switchToDirect');
      secondaryProfileId = BUILTIN_PROFILE_IDS.DIRECT;
    } else {
      primaryAction = 'apply-site-rule';
      primaryLabel = t(lang, 'switchToDirect');
      primaryProfileId = BUILTIN_PROFILE_IDS.DIRECT;
      primaryDisabled = state.busy;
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
                ${secondaryProfileId ? `data-profile-id="${esc(secondaryProfileId)}"` : ''}
                ${state.busy ? 'disabled' : ''}>
                ${esc(secondaryLabel)}
              </button>`
            : ''
        }
        <button type="button" class="primary-btn"
          data-action="${primaryAction}"
          ${primaryProfileId ? `data-profile-id="${esc(primaryProfileId)}"` : ''}
          ${primaryDisabled ? 'disabled' : ''}>
          ${esc(primaryLabel)}
        </button>
      </div>
    </section>
  `;
}

function renderSiteSection(lang) {
  const site = state.site;
  const config = state.config;
  if (!config) return '';

  if (!site) {
    return `
      <section class="panel state-panel">
        <h2 class="state-title">${esc(t(lang, 'nonWebTitle'))}</h2>
        <p class="state-desc">${esc(t(lang, 'nonWebBody'))}</p>
        <div class="state-actions">
          <button type="button" class="secondary-btn" data-action="open-options">
            ${icon('settings')}
            <span>${esc(t(lang, 'openOptionsBtn'))}</span>
          </button>
        </div>
      </section>
    `;
  }

  const favUrl = state.tab?.favIconUrl || '';
  const hasFavicon = /^https?:\/\//i.test(favUrl);
  const showScopeToggle = !site.isIp && site.host && site.rootDomain && site.host !== site.rootDomain;
  const fixedProfiles = getFixedProfiles(config);
  const defaultFixedId = getDefaultFixedProfileId(config);

  const scopePattern = scopePatternForSite(site);
  const currentRule = findExactAutoSwitchRule(config, state.scope, scopePattern);
  const ruleProfileId = currentRule?.enabled ? currentRule.profileId : null;
  const isDefaultActive = !currentRule;
  const isDirectActive = ruleProfileId === BUILTIN_PROFILE_IDS.DIRECT;
  const isRejectActive = ruleProfileId === BUILTIN_PROFILE_IDS.REJECT;
  const isProxyActive = Boolean(ruleProfileId && !isDirectActive && !isRejectActive);

  const ruleProfile = isProxyActive ? getProfileById(config, ruleProfileId) : null;
  const effectiveProfile = site.profile;
  const showOutboundName =
    site.verdict === 'proxy' || site.verdict === 'pac'
      ? site.profileName
      : '';
  const endpointText =
    site.verdict === 'proxy' && effectiveProfile ? formatProxyEndpoint(effectiveProfile) : '';

  const matchedRule = site.matchedRule;
  const ruleLine = matchedRule
    ? matchedRule.matchType === 'domain-suffix'
      ? `*.${matchedRule.pattern}`
      : matchedRule.pattern
    : site.layer === 'auto_default'
      ? t(lang, 'ruleDefaultFallback')
      : '';
  const layerText = layerLabel(lang, site.layer);

  const activeId = config.activeProfileId;
  const isAutoMode = activeId === BUILTIN_PROFILE_IDS.AUTO_SWITCH;
  let modeNoticeText = '';
  if (!isAutoMode) {
    if (activeId === BUILTIN_PROFILE_IDS.DIRECT) {
      modeNoticeText = t(lang, 'modeNoticeDirect');
    } else if (activeId === BUILTIN_PROFILE_IDS.SYSTEM) {
      modeNoticeText = t(lang, 'modeNoticeSystem');
    } else {
      const p = getProfileById(config, activeId);
      modeNoticeText =
        p?.kind === 'pac'
          ? t(lang, 'modeNoticePac', { name: p.name })
          : t(lang, 'modeNoticeFixed', { name: p?.name || activeId });
    }
  }

  const triggerProfile = isProxyActive
    ? ruleProfile
    : site.verdict === 'proxy'
      ? effectiveProfile
      : null;
  const triggerDisplayText = triggerProfile
    ? `${triggerProfile.name} · ${formatProxyEndpoint(triggerProfile)}`
    : '';
  const scopeTargetLabel = state.scope === 'domain-suffix' ? `*.${site.rootDomain}` : site.host;

  const failedSet = new Set(state.tab?.failedHosts || []);
  const subHosts = [...state.subHosts].sort((a, b) => {
    const af = a.failed || failedSet.has(a.host) ? 0 : 1;
    const bf = b.failed || failedSet.has(b.host) ? 0 : 1;
    if (af !== bf) return af - bf;
    return b.count - a.count;
  });
  const failedSubCount = subHosts.filter((s) => s.failed || failedSet.has(s.host)).length;

  const parts = [];

  if (modeNoticeText) {
    parts.push(`
      <div class="inline-notice mode-notice">
        ${icon('alert')}
        <span class="mode-notice-text">${esc(modeNoticeText)}</span>
        <button type="button" class="mini-btn" data-action="set-global-mode" data-profile-id="${BUILTIN_PROFILE_IDS.AUTO_SWITCH}" ${state.busy ? 'disabled' : ''}>
          ${esc(t(lang, 'switchToAutoBtn'))}
        </button>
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
                    <button type="button" class="scope-btn ${state.scope === 'domain-suffix' ? 'is-active' : ''}" data-action="set-scope" data-scope="domain-suffix" title="*.${esc(site.rootDomain)}">${esc(t(lang, 'scopeRoot'))}</button>
                    <button type="button" class="scope-btn ${state.scope === 'domain' ? 'is-active' : ''}" data-action="set-scope" data-scope="domain" title="${esc(site.host)}">${esc(t(lang, 'scopeHost'))}</button>
                  </div>`
                : ''
            }
          </div>
          <div class="site-status-row">
            ${renderVerdictPill(lang, site.verdict)}
            ${showOutboundName ? `<span class="outbound-name truncate" title="${esc(showOutboundName)}">${esc(showOutboundName)}</span>` : ''}
            ${endpointText ? `<span class="traffic-inline mono truncate" title="${esc(endpointText)}">${esc(endpointText)}</span>` : ''}
          </div>
          ${
            ruleLine || layerText
              ? `<div class="site-rule-row">
                  <span class="site-rule-label">${esc(t(lang, 'ruleMatchedLabel'))}:</span>
                  ${ruleLine ? `<span class="site-rule-value mono truncate" title="${esc(ruleLine)}">${esc(ruleLine)}</span>` : ''}
                  ${layerText ? `<span class="layer-badge ${layerBadgeClass(site.layer)}">${esc(layerText)}</span>` : ''}
                </div>`
              : ''
          }
        </div>
      </div>

      ${
        site.bypassed
          ? `<div class="inline-notice">${icon('alert')}<span>${esc(t(lang, 'bypassNotice'))}</span></div>`
          : ''
      }

      <div class="access-grid" role="group" aria-label="Site rule control">
        <button type="button"
          class="access-btn ${isDefaultActive ? 'is-active' : ''}"
          data-action="quick-default"
          ${isDefaultActive || state.busy ? 'disabled' : ''}>
          ${esc(t(lang, 'quickDefault'))}
        </button>
        <button type="button"
          class="access-btn is-direct ${isDirectActive ? 'is-active' : ''}"
          data-action="apply-site-rule"
          data-profile-id="${BUILTIN_PROFILE_IDS.DIRECT}"
          ${state.busy ? 'disabled' : ''}>
          ${esc(t(lang, 'quickDirect'))}
        </button>
        <button type="button"
          class="access-btn is-proxy ${isProxyActive ? 'is-active' : ''}"
          data-action="${fixedProfiles.length === 0 ? 'open-options-profiles' : isProxyActive || fixedProfiles.length > 1 ? 'toggle-site-picker' : 'apply-site-rule'}"
          ${defaultFixedId ? `data-profile-id="${esc(defaultFixedId)}"` : ''}
          ${state.busy ? 'disabled' : ''}>
          ${esc(t(lang, 'quickProxy'))}
        </button>
        <button type="button"
          class="access-btn is-reject ${isRejectActive ? 'is-active' : ''}"
          data-action="apply-site-rule"
          data-profile-id="${BUILTIN_PROFILE_IDS.REJECT}"
          ${state.busy ? 'disabled' : ''}>
          ${esc(t(lang, 'quickReject'))}
        </button>
      </div>

      <div class="node-selector">
        <button type="button"
          class="node-trigger ${isProxyActive ? 'is-custom' : ''} ${state.sitePickerOpen ? 'is-open' : ''}"
          data-action="toggle-site-picker"
          aria-expanded="${state.sitePickerOpen}">
          <span class="node-trigger-left">
            <span class="node-trigger-label">${esc(t(lang, 'siteProxyLabel'))}</span>
            ${isProxyActive ? `<span class="node-custom-pill">${esc(t(lang, 'profilePinnedTag'))}</span>` : ''}
          </span>
          <span class="node-trigger-right">
            ${
              triggerDisplayText
                ? `<span class="node-trigger-name truncate" title="${esc(triggerDisplayText)}">${esc(triggerDisplayText)}</span>`
                : `<span class="node-trigger-placeholder truncate">${esc(t(lang, 'chooseProfilePlaceholder'))}</span>`
            }
            <span class="collapse-chevron">${icon('chevron')}</span>
          </span>
        </button>
        ${
          state.sitePickerOpen
            ? `<div class="node-picker">
                <div class="picker-head">
                  <span class="picker-scope-hint mono truncate" title="${esc(t(lang, 'profilePickerApplyTo', { target: scopeTargetLabel }))}">
                    ${esc(t(lang, 'profilePickerApplyTo', { target: scopeTargetLabel }))}
                  </span>
                  <button type="button" class="picker-tool-btn" data-action="open-options-profiles">
                    ${icon('plus')}
                    <span>${esc(t(lang, 'addProfileQuickBtn'))}</span>
                  </button>
                </div>
                ${
                  fixedProfiles.length > 4
                    ? `<div class="picker-search-wrap">
                        ${icon('search')}
                        <input type="search"
                          class="picker-search-input"
                          data-site-search
                          placeholder="${esc(t(lang, 'profileSearchPlaceholder'))}"
                          value="${esc(state.siteQuery)}"
                          autocomplete="off"
                          spellcheck="false" />
                      </div>`
                    : ''
                }
                <div class="node-picker-list" data-site-picker-list role="listbox">
                  ${renderProfileListHtml({
                    lang,
                    profiles: fixedProfiles,
                    query: state.siteQuery,
                    action: 'apply-site-rule',
                    selectedProfileId: isProxyActive ? ruleProfileId : null,
                    activeProfileId: site.verdict === 'proxy' ? site.profileId : null,
                    includePac: false,
                  })}
                </div>
              </div>`
            : ''
        }
      </div>
    </section>
  `);

  const failurePrompt = renderFailurePrompt(lang, site, fixedProfiles);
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
                    const hasErr = Boolean(item.failed || failedSet.has(item.host));
                    const verdictCls = hasErr
                      ? 'is-unknown'
                      : item.verdict === 'direct'
                        ? 'is-direct'
                        : item.verdict === 'reject'
                          ? 'is-reject'
                          : item.verdict === 'system'
                            ? 'is-system'
                            : item.verdict === 'pac'
                              ? 'is-pac'
                              : 'is-proxy';
                    const routeText =
                      item.verdict === 'direct'
                        ? t(lang, 'verdictDirect')
                        : item.verdict === 'system'
                          ? t(lang, 'verdictSystem')
                          : item.verdict === 'reject'
                            ? t(lang, 'verdictReject')
                            : item.profileName || t(lang, 'verdictProxy');
                    const exactRule = item.exactRule;
                    const isSubDirect = Boolean(
                      exactRule?.enabled && exactRule.profileId === BUILTIN_PROFILE_IDS.DIRECT
                    );
                    const isSubProxy = Boolean(
                      exactRule?.enabled &&
                        exactRule.profileId !== BUILTIN_PROFILE_IDS.DIRECT &&
                        exactRule.profileId !== BUILTIN_PROFILE_IDS.REJECT
                    );
                    const isSubPickerOpen = state.subhostPickerHost === item.host;
                    const subProxyAction =
                      fixedProfiles.length === 0
                        ? 'open-options-profiles'
                        : isSubProxy || fixedProfiles.length > 1
                          ? 'toggle-subhost-picker'
                          : 'subhost-rule';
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
                              <span class="truncate">${esc(routeText)}</span>
                              ${exactRule ? `<span class="layer-badge is-compact is-app-site">${esc(t(lang, 'layerCustomRule'))}</span>` : ''}
                            </div>
                          </div>
                          <div class="subhost-actions">
                            <button type="button"
                              class="tiny-pill-btn ${isSubDirect ? 'is-active' : ''}"
                              data-action="subhost-rule"
                              data-host="${esc(item.host)}"
                              data-profile-id="${BUILTIN_PROFILE_IDS.DIRECT}"
                              ${state.busy ? 'disabled' : ''}>
                              ${esc(t(lang, 'quickDirect'))}
                            </button>
                            ${
                              fixedProfiles.length > 0
                                ? `<div class="tiny-split-group ${isSubProxy ? 'is-active' : ''} ${isSubPickerOpen ? 'is-open' : ''}">
                                    <button type="button"
                                      class="tiny-pill-btn tiny-split-main ${isSubProxy ? 'is-active' : ''}"
                                      data-action="${subProxyAction}"
                                      data-host="${esc(item.host)}"
                                      ${defaultFixedId && subProxyAction === 'subhost-rule' ? `data-profile-id="${esc(defaultFixedId)}"` : ''}
                                      ${state.busy ? 'disabled' : ''}>
                                      ${esc(t(lang, 'quickProxy'))}
                                    </button>
                                    <button type="button"
                                      class="tiny-pill-btn tiny-split-caret ${isSubPickerOpen ? 'is-open' : ''}"
                                      data-action="toggle-subhost-picker"
                                      data-host="${esc(item.host)}"
                                      title="${esc(t(lang, 'subhostPickProfileTitle'))}"
                                      aria-expanded="${isSubPickerOpen}"
                                      ${state.busy ? 'disabled' : ''}>
                                      ${icon('chevron')}
                                    </button>
                                  </div>`
                                : ''
                            }
                            ${
                              exactRule
                                ? `<button type="button" class="tiny-pill-btn"
                                    data-action="remove-rule"
                                    data-rule-id="${esc(exactRule.id)}"
                                    data-host="${esc(item.host)}"
                                    ${state.busy ? 'disabled' : ''}>
                                    ${esc(t(lang, 'quickDefault'))}
                                  </button>`
                                : ''
                            }
                          </div>
                        </div>
                        ${
                          isSubPickerOpen
                            ? `<div class="subhost-picker">
                                ${
                                  fixedProfiles.length > 4
                                    ? `<div class="picker-search-wrap is-compact">
                                        ${icon('search')}
                                        <input type="search"
                                          class="picker-search-input"
                                          data-subhost-search
                                          data-host="${esc(item.host)}"
                                          placeholder="${esc(t(lang, 'profileSearchPlaceholder'))}"
                                          value="${esc(state.subhostQuery)}"
                                          autocomplete="off"
                                          spellcheck="false" />
                                      </div>`
                                    : ''
                                }
                                <div class="node-picker-list subhost-picker-list" data-subhost-picker-list role="listbox">
                                  ${renderProfileListHtml({
                                    lang,
                                    profiles: fixedProfiles,
                                    query: state.subhostQuery,
                                    action: 'subhost-rule',
                                    extraDataset: `data-host="${esc(item.host)}"`,
                                    selectedProfileId: isSubProxy ? exactRule.profileId : null,
                                    activeProfileId: item.verdict === 'proxy' ? item.profileId : null,
                                    includePac: false,
                                  })}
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

  return parts.join('');
}

function renderFooter(lang) {
  const prefs = currentPrefs();
  const themePref = prefs.themeOverride;
  const themeIcon = themePref === 'dark' ? 'moon' : themePref === 'light' ? 'sun' : 'monitor';
  const themeTitle =
    themePref === 'dark'
      ? t(lang, 'themeTitleDark')
      : themePref === 'light'
        ? t(lang, 'themeTitleLight')
        : t(lang, 'themeTitleSync');

  const sync = state.syncStatus;
  const syncEnabled = sync?.enabled !== false;
  const syncHasErr = Boolean(syncEnabled && (sync?.lastError || sync?.exceedsQuota));
  const syncLabel = syncHasErr
    ? t(lang, 'syncErrShort')
    : syncEnabled
      ? t(lang, 'syncOnShort')
      : t(lang, 'syncOffShort');
  const syncCls = syncHasErr ? 'is-error' : syncEnabled ? 'is-on' : '';

  return `
    <footer class="app-footer">
      <div class="footer-left">
        <button type="button" class="reload-toggle" data-action="toggle-auto-reload"
          title="${esc(t(lang, 'footerAutoReload'))}">
          <span class="switch-pill is-sm ${prefs.autoReloadOnRuleChange ? 'is-on' : ''}"></span>
          <span>${esc(t(lang, 'autoReloadLabel'))}</span>
        </button>
        <button type="button" class="footer-pill-btn sync-pill-btn ${syncCls}"
          data-action="open-options-sync"
          title="${esc(syncEnabled ? t(lang, 'syncTitleOn') : t(lang, 'syncTitleOff'))}">
          ${icon(syncEnabled ? 'cloud' : 'cloudOff')}
          <span>${esc(syncLabel)}</span>
        </button>
      </div>
      <div class="footer-right">
        <button type="button" class="footer-pill-btn" data-action="open-options" title="${esc(t(lang, 'optionsTitle'))}">
          ${icon('settings')}
        </button>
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
  const hasSite = Boolean(state.config && state.site);
  const hasRichContent = Boolean(
    hasSite &&
      (state.sitePickerOpen ||
        state.globalPickerOpen ||
        Boolean(state.subhostPickerHost) ||
        state.subHosts.length > 0 ||
        (state.tab?.mainError && state.tab.mainError.host === state.site?.host))
  );
  root.className = hasSite
    ? hasRichContent
      ? 'app-shell is-site is-rich'
      : 'app-shell is-site'
    : 'app-shell';

  let bodyHtml = '';
  if (state.loading && !state.config) {
    bodyHtml = `
      <div class="panel" style="display:flex;flex-direction:column;gap:8px;">
        <div class="skeleton" style="width:52%;"></div>
        <div class="skeleton" style="width:100%;height:34px;"></div>
      </div>
    `;
  } else {
    const notices = [];
    if (
      state.proxyControlLevel === 'controlled_by_other_extensions' ||
      state.proxyControlLevel === 'not_controllable'
    ) {
      notices.push(`
        <div class="guard-strip is-danger">
          ${icon('shield')}
          <span>${esc(t(lang, 'conflictNotice'))}</span>
        </div>
      `);
    }
    if (state.lastProxyError) {
      notices.push(`
        <div class="inline-notice">
          ${icon('alert')}
          <span>${esc(t(lang, 'proxyErrorNotice', { error: state.lastProxyError }))}</span>
        </div>
      `);
    }
    bodyHtml = `
      ${notices.join('')}
      ${renderGlobalModePanel(lang)}
      ${renderSiteSection(lang)}
    `;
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

document.addEventListener('input', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement)) return;
  const lang = currentLang();
  if (target.matches('[data-global-search]')) {
    state.globalQuery = target.value;
    const list = document.querySelector('[data-global-picker-list]');
    if (list && state.config) {
      list.innerHTML = renderProfileListHtml({
        lang,
        profiles: state.config.profiles || [],
        query: state.globalQuery,
        action: 'set-global-mode',
        selectedProfileId: state.config.activeProfileId,
        includePac: true,
      });
      scheduleHostResize();
    }
  } else if (target.matches('[data-site-search]')) {
    state.siteQuery = target.value;
    const list = document.querySelector('[data-site-picker-list]');
    if (list && state.config && state.site) {
      const rule = findExactAutoSwitchRule(state.config, state.scope, scopePatternForSite(state.site));
      list.innerHTML = renderProfileListHtml({
        lang,
        profiles: getFixedProfiles(state.config),
        query: state.siteQuery,
        action: 'apply-site-rule',
        selectedProfileId: rule?.enabled ? rule.profileId : null,
        activeProfileId: state.site.verdict === 'proxy' ? state.site.profileId : null,
        includePac: false,
      });
      scheduleHostResize();
    }
  } else if (target.matches('[data-subhost-search]')) {
    state.subhostQuery = target.value;
    const host = target.dataset.host || state.subhostPickerHost;
    const list = document.querySelector('[data-subhost-picker-list]');
    if (list && host && state.config) {
      const item = state.subHosts.find((s) => s.host === host);
      list.innerHTML = renderProfileListHtml({
        lang,
        profiles: getFixedProfiles(state.config),
        query: state.subhostQuery,
        action: 'subhost-rule',
        extraDataset: `data-host="${esc(host)}"`,
        selectedProfileId: item?.exactRule?.enabled ? item.exactRule.profileId : null,
        activeProfileId: item?.verdict === 'proxy' ? item.profileId : null,
        includePac: false,
      });
      scheduleHostResize();
    }
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (state.globalPickerOpen || state.sitePickerOpen || state.subhostPickerHost) {
    event.preventDefault();
    state.globalPickerOpen = false;
    state.globalQuery = '';
    state.sitePickerOpen = false;
    state.siteQuery = '';
    state.subhostPickerHost = null;
    state.subhostQuery = '';
    render();
    return;
  }
  if (VIEW_MODE === 'overlay') {
    event.preventDefault();
    window.parent?.postMessage({ type: 'ps:overlay-close' }, '*');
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
    case 'set-scope':
      state.scope = btn.dataset.scope || 'domain-suffix';
      render();
      break;
    case 'toggle-global-picker':
      state.globalPickerOpen = !state.globalPickerOpen;
      if (state.globalPickerOpen) {
        state.sitePickerOpen = false;
        state.subhostPickerHost = null;
      }
      render();
      if (state.globalPickerOpen) focusPickerInput('[data-global-search]');
      break;
    case 'toggle-site-picker':
      state.sitePickerOpen = !state.sitePickerOpen;
      if (state.sitePickerOpen) {
        state.globalPickerOpen = false;
        state.subhostPickerHost = null;
      }
      render();
      if (state.sitePickerOpen) focusPickerInput('[data-site-search]');
      break;
    case 'open-site-picker':
      state.sitePickerOpen = true;
      state.globalPickerOpen = false;
      state.subhostPickerHost = null;
      render();
      focusPickerInput('[data-site-search]');
      break;
    case 'toggle-subhost-picker': {
      const host = btn.dataset.host;
      if (!host) break;
      if (state.subhostPickerHost === host) {
        state.subhostPickerHost = null;
        state.subhostQuery = '';
        render();
      } else {
        state.subhostPickerHost = host;
        state.subhostQuery = '';
        state.sitePickerOpen = false;
        state.globalPickerOpen = false;
        render();
        focusPickerInput('[data-subhost-search]');
      }
      break;
    }
    case 'toggle-subhosts':
      state.expandedSubHosts = !state.expandedSubHosts;
      render();
      break;
    case 'set-global-mode': {
      const profileId = btn.dataset.profileId;
      if (!profileId) break;
      const modeLabel = profileDisplayName(lang, profileId);
      await runMutation(
        async () => {
          const res = await sendMessage('set_active_profile', { profileId });
          state.globalPickerOpen = false;
          state.globalQuery = '';
          return res;
        },
        t(lang, 'toastModeSwitched', { mode: modeLabel }),
        true
      );
      break;
    }
    case 'apply-site-rule': {
      const profileId = btn.dataset.profileId;
      const site = state.site;
      if (!profileId || !site) break;
      const pattern = scopePatternForSite(site);
      const policyLabel = profileDisplayName(lang, profileId);
      await runMutation(
        async () => {
          const res = await sendMessage('set_site_rule', {
            matchType: state.scope,
            pattern,
            profileId,
            switchToAuto: true,
          });
          state.sitePickerOpen = false;
          state.siteQuery = '';
          return res;
        },
        (res) =>
          res?.switchedToAuto
            ? t(lang, 'toastSwitchedAndAuto', { target: pattern, policy: policyLabel })
            : t(lang, 'toastSwitched', { target: pattern, policy: policyLabel }),
        true
      );
      break;
    }
    case 'quick-default': {
      const site = state.site;
      if (!site) break;
      const pattern = scopePatternForSite(site);
      const rule = findExactAutoSwitchRule(state.config, state.scope, pattern);
      if (!rule) break;
      await runMutation(
        async () => {
          const res = await sendMessage('remove_site_rule', { ruleId: rule.id });
          state.sitePickerOpen = false;
          state.siteQuery = '';
          return res;
        },
        t(lang, 'toastRestored', { target: pattern }),
        true
      );
      break;
    }
    case 'subhost-rule': {
      const host = btn.dataset.host;
      const profileId = btn.dataset.profileId;
      if (!host || !profileId) break;
      const policyLabel = profileDisplayName(lang, profileId);
      await runMutation(
        async () => {
          const res = await sendMessage('set_site_rule', {
            matchType: 'domain',
            pattern: host,
            profileId,
            switchToAuto: true,
          });
          state.subhostPickerHost = null;
          state.subhostQuery = '';
          return res;
        },
        (res) =>
          res?.switchedToAuto
            ? t(lang, 'toastSwitchedAndAuto', { target: host, policy: policyLabel })
            : t(lang, 'toastSwitched', { target: host, policy: policyLabel }),
        true
      );
      break;
    }
    case 'remove-rule': {
      const ruleId = btn.dataset.ruleId;
      const targetHost = btn.dataset.host || state.site?.host || '';
      if (!ruleId) break;
      await runMutation(
        async () => {
          const res = await sendMessage('remove_site_rule', { ruleId });
          if (state.subhostPickerHost === btn.dataset.host) {
            state.subhostPickerHost = null;
            state.subhostQuery = '';
          }
          return res;
        },
        t(lang, 'toastRestored', { target: targetHost }),
        true
      );
      break;
    }
    case 'open-options':
      await sendMessage('open_options', { hash: '' });
      if (VIEW_MODE !== 'overlay') window.close();
      break;
    case 'open-options-profiles':
      await sendMessage('open_options', { hash: 'profiles' });
      if (VIEW_MODE !== 'overlay') window.close();
      break;
    case 'open-options-sync':
      await sendMessage('open_options', { hash: 'sync' });
      if (VIEW_MODE !== 'overlay') window.close();
      break;
    case 'toggle-auto-reload': {
      const next = !currentPrefs().autoReloadOnRuleChange;
      const res = await sendMessage('set_prefs', { autoReloadOnRuleChange: next });
      if (res?.config) state.config = res.config;
      if (res?.syncStatus) state.syncStatus = res.syncStatus;
      render();
      break;
    }
    case 'cycle-theme': {
      const order = ['sync', 'light', 'dark'];
      const cur = currentPrefs().themeOverride;
      const next = order[(order.indexOf(cur) + 1) % order.length];
      const res = await sendMessage('set_prefs', { themeOverride: next });
      if (res?.config) state.config = res.config;
      if (res?.syncStatus) state.syncStatus = res.syncStatus;
      applyThemeAndAccent();
      render();
      break;
    }
    case 'toggle-lang': {
      const next = currentLang() === 'zh-CN' ? 'en' : 'zh-CN';
      const res = await sendMessage('set_prefs', { languageOverride: next });
      if (res?.config) state.config = res.config;
      if (res?.syncStatus) state.syncStatus = res.syncStatus;
      applyThemeAndAccent();
      render();
      break;
    }
  }
});

if (chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'ps_config_updated') {
      refreshState(true);
    }
  });
}

(async function init() {
  applyThemeAndAccent();
  render();
  if (VIEW_MODE === 'overlay' && typeof ResizeObserver !== 'undefined') {
    const root = document.getElementById('app');
    if (root && !resizeObserverAttached) {
      resizeObserverAttached = true;
      new ResizeObserver(() => scheduleHostResize()).observe(root);
    }
  }
  await refreshState(false);
})();
