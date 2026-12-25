import { accentColorHex, icon } from '../shared/brand.js';
import { formatBytes, formatRelativeTime, isIpAddress } from '../shared/domain.js';
import {
  BUILTIN_PROFILE_IDS,
  DEFAULT_BYPASS_LIST,
  PROXY_SCHEMES,
  formatProxyEndpoint,
  formatProxyScheme,
  generateId,
  getFixedProfiles,
  getProfileById,
  normalizeConfig,
  sanitizeBypassList,
} from '../shared/proxy.js';
import { resolveLanguage, t } from '../shared/i18n.js';

const VALID_TABS = ['profiles', 'autoswitch', 'sync', 'general'];

function tabFromHash() {
  const raw = window.location.hash.replace(/^#/, '').trim().toLowerCase();
  return VALID_TABS.includes(raw) ? raw : 'profiles';
}

const state = {
  tab: tabFromHash(),
  config: null,
  syncStatus: null,
  ruleListInfo: null,
  proxyControlLevel: 'controllable_by_this_extension',
  busy: false,
  updatingRuleList: false,
  editingProfile: null, // null | draft object
  ruleSearch: '',
  batchOpen: false,
  ruleListDraft: null, // { url, format, profileId }
  ruleListDraftDirty: false,
  ruleListError: '',
  ruleListPreviewOpen: false,
  newRule: {
    matchType: 'domain-suffix',
    pattern: '',
    profileId: '',
  },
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
      syncCredentials: true,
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
}

function showToast(message, isError = false) {
  clearTimeout(state.toastTimer);
  state.toast = { message, isError };
  render();
  state.toastTimer = setTimeout(() => {
    state.toast = null;
    render();
  }, 2600);
}

async function refreshState() {
  try {
    const res = await sendMessage('get_state', {});
    state.config = res.config;
    state.syncStatus = res.syncStatus;
    state.ruleListInfo = res.ruleListInfo;
    state.proxyControlLevel = res.proxyControlLevel || 'controllable_by_this_extension';
    const fixed = getFixedProfiles(state.config);
    if (!state.newRule.profileId || !fixed.some((p) => p.id === state.newRule.profileId)) {
      state.newRule.profileId = fixed[0]?.id || BUILTIN_PROFILE_IDS.DIRECT;
    }
    if (!state.ruleListDraftDirty && state.config?.autoSwitch?.ruleList) {
      const rl = state.config.autoSwitch.ruleList;
      state.ruleListDraft = {
        url: rl.url || '',
        format: rl.format || 'autoproxy',
        profileId: rl.profileId || BUILTIN_PROFILE_IDS.DIRECT,
      };
    }
  } catch (error) {
    showToast(`${t(currentLang(), 'toastErrorPrefix')}${error?.message || error}`, true);
  } finally {
    applyThemeAndAccent();
    render();
  }
}

async function saveUpdatedConfig(nextConfig, toastMessage = null) {
  if (state.busy) return;
  const lang = currentLang();
  state.busy = true;
  render();
  try {
    const res = await sendMessage('save_config', { config: nextConfig });
    state.config = res.config;
    state.syncStatus = res.syncStatus;
    applyThemeAndAccent();
    if (res.syncOk === false && res.syncError) {
      showToast(`${t(lang, 'toastErrorPrefix')}${res.syncError}`, true);
    } else if (toastMessage) {
      showToast(toastMessage);
    }
  } catch (error) {
    showToast(`${t(lang, 'toastErrorPrefix')}${error?.message || error}`, true);
  } finally {
    state.busy = false;
    render();
  }
}

function activeModeLabel(lang) {
  const id = state.config?.activeProfileId;
  if (id === BUILTIN_PROFILE_IDS.DIRECT) return t(lang, 'modeDirect');
  if (id === BUILTIN_PROFILE_IDS.SYSTEM) return t(lang, 'modeSystem');
  if (id === BUILTIN_PROFILE_IDS.AUTO_SWITCH) return t(lang, 'modeAuto');
  const p = getProfileById(state.config, id);
  return p ? p.name : t(lang, 'modeSystem');
}

function matchTypeLabel(lang, matchType) {
  switch (matchType) {
    case 'domain':
      return t(lang, 'matchTypeDomain');
    case 'wildcard':
      return t(lang, 'matchTypeWildcard');
    case 'cidr':
      return t(lang, 'matchTypeCidr');
    default:
      return t(lang, 'matchTypeSuffix');
  }
}

function renderTargetOptionsHtml(lang, selectedId, includeReject = true) {
  const fixed = getFixedProfiles(state.config);
  const opts = [
    `<option value="${BUILTIN_PROFILE_IDS.DIRECT}" ${selectedId === BUILTIN_PROFILE_IDS.DIRECT ? 'selected' : ''}>${esc(t(lang, 'quickDirect'))}</option>`,
    ...fixed.map(
      (p) =>
        `<option value="${esc(p.id)}" ${selectedId === p.id ? 'selected' : ''}>${esc(`${p.name} (${formatProxyEndpoint(p)})`)}</option>`
    ),
  ];
  if (includeReject) {
    opts.push(
      `<option value="${BUILTIN_PROFILE_IDS.REJECT}" ${selectedId === BUILTIN_PROFILE_IDS.REJECT ? 'selected' : ''}>${esc(t(lang, 'quickReject'))}</option>`
    );
  }
  return opts.join('');
}

function renderSidebar(lang) {
  const sync = state.syncStatus;
  const syncOn = sync?.enabled !== false;
  const syncErr = Boolean(syncOn && (sync?.lastError || sync?.exceedsQuota));
  const navItems = [
    { id: 'profiles', icon: 'server', label: t(lang, 'navProfiles') },
    { id: 'autoswitch', icon: 'layers', label: t(lang, 'navAutoSwitch') },
    { id: 'sync', icon: 'cloud', label: t(lang, 'navSync') },
    { id: 'general', icon: 'sliders', label: t(lang, 'navGeneral') },
  ];

  return `
    <aside class="options-sidebar">
      <div class="brand-card">
        <img class="brand-icon" src="icons/icon-48.png" alt="" />
        <div class="brand-copy">
          <span class="brand-title truncate">${esc(t(lang, 'appName'))}</span>
          <span class="brand-sub truncate">${esc(t(lang, 'appSubtitle'))}</span>
        </div>
      </div>

      <nav class="nav-list" aria-label="Settings">
        ${navItems
          .map(
            (item) => `
            <button type="button"
              class="nav-btn ${state.tab === item.id ? 'is-active' : ''}"
              data-action="switch-tab"
              data-tab="${item.id}">
              ${icon(item.icon)}
              <span>${esc(item.label)}</span>
            </button>
          `
          )
          .join('')}
      </nav>

      <div class="sidebar-status">
        <div class="sidebar-status-row">
          <span>${esc(t(lang, 'globalModeLabel'))}</span>
          <span class="status-badge is-accent truncate">${esc(activeModeLabel(lang))}</span>
        </div>
        <div class="sidebar-status-row">
          <span>Chrome Sync</span>
          <span class="status-badge ${syncErr ? 'is-danger' : syncOn ? 'is-ok' : ''}">
            ${esc(syncErr ? t(lang, 'syncErrShort') : syncOn ? t(lang, 'syncOnShort') : t(lang, 'syncOffShort'))}
          </span>
        </div>
      </div>
    </aside>
  `;
}

function renderProfileEditor(lang, draft) {
  const isPac = draft.kind === 'pac';
  const swatches = [0, 1, 2, 3, 4, 5]
    .map((idx) => {
      const hex = accentColorHex(idx);
      const active = (draft.colorIndex ?? 0) === idx;
      return `
        <button type="button"
          class="color-swatch ${active ? 'is-active' : ''}"
          style="background:${hex}"
          data-action="draft-color"
          data-color-index="${idx}"
          title="${esc(t(lang, `accent${idx}`))}">
          ${active ? icon('check') : ''}
        </button>
      `;
    })
    .join('');

  return `
    <form class="panel" id="profile-editor-form">
      <div class="panel-head">
        <h2 class="panel-title">${esc(draft._isNew ? (isPac ? t(lang, 'newPacProfile') : t(lang, 'newFixedProfile')) : `${t(lang, 'editBtn')} · ${draft.name}`)}</h2>
      </div>

      <div class="form-grid">
        <label class="field">
          <span class="field-label">${esc(t(lang, 'profileNameLabel'))}</span>
          <input type="text" class="text-input" name="name" required value="${esc(draft.name)}" />
        </label>
        <div class="field">
          <span class="field-label">${esc(t(lang, 'profileColorLabel'))}</span>
          <div class="color-swatches">${swatches}</div>
        </div>
      </div>

      ${
        isPac
          ? `
            <div class="form-grid">
              <label class="field full">
                <span class="field-label">${esc(t(lang, 'profilePacUrlLabel'))}</span>
                <input type="url" class="text-input mono" name="pacUrl" placeholder="https://example.com/proxy.pac" value="${esc(draft.pacUrl || '')}" />
              </label>
              <label class="field full">
                <span class="field-label">${esc(t(lang, 'profilePacScriptLabel'))}</span>
                <textarea class="textarea-input mono" name="pacScript" rows="6" placeholder="function FindProxyForURL(url, host) {\n  return 'DIRECT';\n}">${esc(draft.pacScript || '')}</textarea>
              </label>
            </div>
          `
          : `
            <div class="form-grid cols-3">
              <label class="field">
                <span class="field-label">${esc(t(lang, 'profileSchemeLabel'))}</span>
                <select class="select-input" name="scheme">
                  ${PROXY_SCHEMES.map(
                    (s) =>
                      `<option value="${s}" ${draft.scheme === s ? 'selected' : ''}>${formatProxyScheme(s)}</option>`
                  ).join('')}
                </select>
              </label>
              <label class="field">
                <span class="field-label">${esc(t(lang, 'profileHostLabel'))}</span>
                <input type="text" class="text-input mono" name="host" required placeholder="127.0.0.1" value="${esc(draft.host)}" />
              </label>
              <label class="field">
                <span class="field-label">${esc(t(lang, 'profilePortLabel'))}</span>
                <input type="number" class="text-input mono tabular" name="port" min="1" max="65535" required value="${esc(draft.port)}" />
              </label>
            </div>

            <div class="preset-row">
              <span class="preset-label">${esc(t(lang, 'profilePresetsLabel'))}:</span>
              ${[7890, 7897, 1080, 10808, 6152, 8080]
                .map(
                  (p) =>
                    `<button type="button" class="chip-btn mono" data-action="draft-port" data-port="${p}">${p}</button>`
                )
                .join('')}
            </div>

            <div class="form-grid">
              <label class="field">
                <span class="field-label">${esc(t(lang, 'profileUsernameLabel'))}</span>
                <input type="text" class="text-input" name="username" autocomplete="off" value="${esc(draft.username || '')}" />
              </label>
              <label class="field">
                <span class="field-label">${esc(t(lang, 'profilePasswordLabel'))}</span>
                <input type="password" class="text-input" name="password" autocomplete="new-password" value="${esc(draft.password || '')}" />
              </label>
              <label class="field full">
                <span class="field-label">${esc(t(lang, 'profileBypassLabel'))}</span>
                <textarea class="textarea-input mono" name="bypassList" rows="4">${esc((draft.bypassList || DEFAULT_BYPASS_LIST).join('\n'))}</textarea>
              </label>
            </div>
          `
      }

      <div class="form-footer">
        <button type="button" class="secondary-btn" data-action="cancel-profile-edit">${esc(t(lang, 'cancelBtn'))}</button>
        <button type="submit" class="primary-btn" ${state.busy ? 'disabled' : ''}>${esc(t(lang, 'saveProfileBtn'))}</button>
      </div>
    </form>
  `;
}

function renderProfilesTab(lang) {
  const profiles = state.config?.profiles || [];
  const activeId = state.config?.activeProfileId;

  return `
    <div class="page-head">
      <div>
        <h1 class="page-title">${esc(t(lang, 'profilesTitle'))}</h1>
        <p class="page-desc">${esc(t(lang, 'profilesDesc'))}</p>
      </div>
      <div class="page-actions">
        <button type="button" class="secondary-btn" data-action="new-pac-profile">
          ${icon('plus')}
          <span>${esc(t(lang, 'newPacProfile'))}</span>
        </button>
        <button type="button" class="primary-btn" data-action="new-fixed-profile">
          ${icon('plus')}
          <span>${esc(t(lang, 'newFixedProfile'))}</span>
        </button>
      </div>
    </div>

    ${state.editingProfile ? renderProfileEditor(lang, state.editingProfile) : ''}

    <section class="panel">
      ${
        profiles.length === 0
          ? `<div class="empty-box"><strong>${esc(t(lang, 'profileEmptyTitle'))}</strong><br/>${esc(t(lang, 'profileEmptyDesc'))}</div>`
          : `<div class="profile-list">
              ${profiles
                .map((p) => {
                  const isActive = activeId === p.id;
                  const hex = accentColorHex(p.colorIndex ?? 0);
                  const proto = p.kind === 'pac' ? 'PAC' : formatProxyScheme(p.scheme);
                  const ep = formatProxyEndpoint(p);
                  return `
                    <div class="profile-card ${isActive ? 'is-active' : ''}">
                      <div class="profile-card-left">
                        <span class="profile-dot" style="background:${esc(hex)}"></span>
                        <div class="profile-meta">
                          <div class="profile-name-row">
                            <span class="profile-name truncate">${esc(p.name)}</span>
                            <span class="meta-pill">${esc(proto)}</span>
                            ${isActive ? `<span class="status-badge is-accent">${esc(t(lang, 'activeBadge'))}</span>` : ''}
                          </div>
                          <span class="profile-endpoint mono truncate">${esc(ep)}</span>
                        </div>
                      </div>
                      <div class="profile-card-actions">
                        ${
                          !isActive
                            ? `<button type="button" class="mini-btn" data-action="activate-profile" data-profile-id="${esc(p.id)}" ${state.busy ? 'disabled' : ''}>${esc(t(lang, 'useNowBtn'))}</button>`
                            : ''
                        }
                        <button type="button" class="mini-btn" data-action="edit-profile" data-profile-id="${esc(p.id)}">${esc(t(lang, 'editBtn'))}</button>
                        <button type="button" class="icon-btn is-danger" data-action="delete-profile" data-profile-id="${esc(p.id)}" title="${esc(t(lang, 'deleteBtn'))}">
                          ${icon('trash')}
                        </button>
                      </div>
                    </div>
                  `;
                })
                .join('')}
            </div>`
      }
    </section>
  `;
}

function renderAutoSwitchTab(lang) {
  const auto = state.config.autoSwitch;
  const rules = auto.rules || [];
  const q = state.ruleSearch.trim().toLowerCase();
  const indexedRules = rules
    .map((rule, index) => ({ rule, index }))
    .filter(({ rule }) => !q || rule.pattern.toLowerCase().includes(q));
  const rl = auto.ruleList;
  const rlInfo = state.ruleListInfo;

  return `
    <div class="page-head">
      <div>
        <h1 class="page-title">${esc(t(lang, 'autoSwitchTitle'))}</h1>
        <p class="page-desc">${esc(t(lang, 'autoSwitchDesc'))}</p>
      </div>
      <div class="page-actions">
        <button type="button" class="secondary-btn" data-action="toggle-batch-import">
          ${icon('plus')}
          <span>${esc(t(lang, 'batchImportBtn'))}</span>
        </button>
      </div>
    </div>

    <section class="panel">
      <div class="setting-row">
        <div class="setting-copy">
          <div class="setting-title">${esc(t(lang, 'autoDefaultLabel'))}</div>
        </div>
        <select class="select-input" style="max-width:240px;" data-action-change="set-auto-default">
          ${renderTargetOptionsHtml(lang, auto.defaultProfileId, true)}
        </select>
      </div>
    </section>

    <form class="panel" id="add-rule-form">
      <div class="rule-add-bar">
        <label class="field">
          <span class="field-label">${esc(t(lang, 'ruleMatchTypeLabel'))}</span>
          <select class="select-input" name="matchType">
            <option value="domain-suffix" ${state.newRule.matchType === 'domain-suffix' ? 'selected' : ''}>${esc(t(lang, 'matchTypeSuffix'))}</option>
            <option value="domain" ${state.newRule.matchType === 'domain' ? 'selected' : ''}>${esc(t(lang, 'matchTypeDomain'))}</option>
            <option value="wildcard" ${state.newRule.matchType === 'wildcard' ? 'selected' : ''}>${esc(t(lang, 'matchTypeWildcard'))}</option>
            <option value="cidr" ${state.newRule.matchType === 'cidr' ? 'selected' : ''}>${esc(t(lang, 'matchTypeCidr'))}</option>
          </select>
        </label>
        <label class="field">
          <span class="field-label">${esc(t(lang, 'rulePatternLabel'))}</span>
          <input type="text" class="text-input mono" name="pattern" placeholder="${esc(t(lang, 'rulePatternPlaceholder'))}" value="${esc(state.newRule.pattern)}" required />
        </label>
        <label class="field">
          <span class="field-label">${esc(t(lang, 'ruleTargetLabel'))}</span>
          <select class="select-input" name="profileId">
            ${renderTargetOptionsHtml(lang, state.newRule.profileId, true)}
          </select>
        </label>
        <button type="submit" class="primary-btn" ${state.busy ? 'disabled' : ''}>
          ${icon('plus')}
          <span>${esc(t(lang, 'addRuleBtn'))}</span>
        </button>
      </div>

      ${
        state.batchOpen
          ? `<div class="field" style="margin-top:4px;">
              <textarea class="textarea-input mono" id="batch-rules-textarea" rows="5" placeholder="${esc(t(lang, 'batchImportPlaceholder'))}"></textarea>
              <div class="form-footer">
                <button type="button" class="secondary-btn" data-action="toggle-batch-import">${esc(t(lang, 'cancelBtn'))}</button>
                <button type="button" class="primary-btn" data-action="confirm-batch-import">${esc(t(lang, 'batchImportConfirm'))}</button>
              </div>
            </div>`
          : ''
      }
    </form>

    <section class="panel">
      <div class="panel-head">
        <h2 class="panel-title">${esc(t(lang, 'autoSwitchTitle'))} (${rules.length})</h2>
        <input type="search" class="text-input" style="max-width:220px;height:30px;" data-rule-search placeholder="${esc(t(lang, 'rulesSearchPlaceholder'))}" value="${esc(state.ruleSearch)}" />
      </div>

      ${
        indexedRules.length === 0
          ? `<div class="empty-box">${esc(t(lang, 'rulesEmpty'))}</div>`
          : `<div class="rule-list">
              ${indexedRules
                .map(
                  ({ rule, index }) => `
                  <div class="rule-row ${rule.enabled ? '' : 'is-disabled'}">
                    <div class="rule-row-left">
                      <button type="button"
                        class="switch-pill is-sm ${rule.enabled ? 'is-on' : ''}"
                        data-action="toggle-rule-enabled"
                        data-rule-id="${esc(rule.id)}"
                        aria-pressed="${rule.enabled}"></button>
                      <span class="meta-pill">${esc(matchTypeLabel(lang, rule.matchType))}</span>
                      <span class="rule-pattern mono truncate" title="${esc(rule.pattern)}">${esc(rule.matchType === 'domain-suffix' ? `*.${rule.pattern}` : rule.pattern)}</span>
                    </div>
                    <div class="rule-row-right">
                      <select class="rule-select" data-action-change="set-rule-target" data-rule-id="${esc(rule.id)}">
                        ${renderTargetOptionsHtml(lang, rule.profileId, true)}
                      </select>
                      <button type="button" class="icon-btn" data-action="move-rule-up" data-index="${index}" title="${esc(t(lang, 'moveUpTitle'))}" ${index === 0 ? 'disabled' : ''}>
                        ${icon('arrowUp')}
                      </button>
                      <button type="button" class="icon-btn" data-action="move-rule-down" data-index="${index}" title="${esc(t(lang, 'moveDownTitle'))}" ${index === rules.length - 1 ? 'disabled' : ''}>
                        ${icon('arrowDown')}
                      </button>
                      <button type="button" class="icon-btn is-danger" data-action="delete-rule" data-rule-id="${esc(rule.id)}" title="${esc(t(lang, 'deleteBtn'))}">
                        ${icon('trash')}
                      </button>
                    </div>
                  </div>
                `
                )
                .join('')}
            </div>`
      }
    </section>

    <section class="panel">
      <div class="panel-head">
        <div>
          <h2 class="panel-title">${esc(t(lang, 'ruleListTitle'))}</h2>
          <p class="panel-sub">${esc(t(lang, 'ruleListDesc'))}</p>
        </div>
        <button type="button"
          class="switch-pill ${rl.enabled ? 'is-on' : ''}"
          data-action="toggle-rule-list"
          aria-pressed="${rl.enabled}"></button>
      </div>

      <div class="form-grid">
        <label class="field full">
          <span class="field-label">${esc(t(lang, 'ruleListUrlLabel'))}</span>
          <input type="url" class="text-input mono" id="rule-list-url" data-rule-list-field="url" placeholder="https://raw.githubusercontent.com/gfwlist/gfwlist/master/gfwlist.txt" value="${esc(state.ruleListDraft?.url ?? rl.url ?? '')}" />
        </label>
        <label class="field">
          <span class="field-label">${esc(t(lang, 'ruleListFormatLabel'))}</span>
          <select class="select-input" id="rule-list-format" data-rule-list-field="format">
            <option value="autoproxy" ${(state.ruleListDraft?.format ?? rl.format) === 'autoproxy' ? 'selected' : ''}>${esc(t(lang, 'ruleListFormatAutoProxy'))}</option>
            <option value="domains" ${(state.ruleListDraft?.format ?? rl.format) === 'domains' ? 'selected' : ''}>${esc(t(lang, 'ruleListFormatDomains'))}</option>
          </select>
        </label>
        <label class="field">
          <span class="field-label">${esc(t(lang, 'ruleListTargetLabel'))}</span>
          <select class="select-input" id="rule-list-target" data-rule-list-field="profileId">
            ${renderTargetOptionsHtml(lang, state.ruleListDraft?.profileId ?? rl.profileId, true)}
          </select>
        </label>
      </div>

      ${
        state.ruleListError
          ? `<div class="inline-notice is-danger">${icon('alert')}<span>${esc(state.ruleListError)}</span></div>`
          : ''
      }

      <div class="panel-head">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <span class="quota-meta">
            ${
              rlInfo?.fetchedAt
                ? esc(
                    t(lang, 'ruleListStats', {
                      count: rlInfo.cachedCount,
                      exceptions: rlInfo.exceptionCount || 0,
                      time: formatRelativeTime(rlInfo.fetchedAt, lang),
                    })
                  )
                : esc(t(lang, 'ruleListNotFetched'))
            }
          </span>
          ${
            rlInfo?.cachedCount > 0
              ? `<button type="button" class="mini-btn" data-action="toggle-rule-list-preview">
                  ${esc(state.ruleListPreviewOpen ? t(lang, 'ruleListPreviewHide') : t(lang, 'ruleListPreviewToggle'))}
                </button>`
              : ''
          }
        </div>
        <div class="page-actions">
          <button type="button" class="secondary-btn" data-action="save-rule-list-settings" ${state.busy ? 'disabled' : ''}>
            ${esc(t(lang, 'saveProfileBtn'))}
          </button>
          <button type="button" class="primary-btn" data-action="update-rule-list" ${state.updatingRuleList ? 'disabled' : ''}>
            ${icon('refresh')}
            <span>${esc(state.updatingRuleList ? t(lang, 'ruleListUpdating') : t(lang, 'ruleListUpdateBtn'))}</span>
          </button>
        </div>
      </div>

      ${
        state.ruleListPreviewOpen && rlInfo?.sample?.length > 0
          ? `<div class="rule-list-preview">
              <div class="quota-meta">${esc(t(lang, 'ruleListPreviewNote', { shown: rlInfo.sample.length, total: rlInfo.cachedCount }))}</div>
              <pre class="rule-list-preview-code mono">${esc(rlInfo.sample.join('\n'))}</pre>
            </div>`
          : ''
      }
    </section>
  `;
}

function renderSyncTab(lang) {
  const sync = state.syncStatus || {
    enabled: true,
    bytesUsed: 0,
    quotaBytes: 102400,
    chunks: 0,
    lastSyncedAt: 0,
    lastError: '',
    exceedsQuota: false,
  };
  const prefs = currentPrefs();
  const pct = Math.min(100, Math.round((sync.bytesUsed / Math.max(1, sync.quotaBytes)) * 100));
  const fillCls = pct >= 90 || sync.exceedsQuota ? 'is-danger' : pct >= 70 ? 'is-warn' : '';
  const lastSyncText = sync.lastSyncedAt
    ? formatRelativeTime(sync.lastSyncedAt, lang)
    : t(lang, 'syncNever');

  return `
    <div class="page-head">
      <div>
        <h1 class="page-title">${esc(t(lang, 'syncTitle'))}</h1>
        <p class="page-desc">${esc(t(lang, 'syncDesc'))}</p>
      </div>
    </div>

    <section class="panel">
      <div class="setting-row">
        <div class="setting-copy">
          <div class="setting-title">${esc(t(lang, 'syncEnableLabel'))}</div>
          <div class="setting-desc">${esc(t(lang, 'syncEnableDesc'))}</div>
        </div>
        <button type="button"
          class="switch-pill ${sync.enabled ? 'is-on' : ''}"
          data-action="toggle-sync-enabled"
          aria-pressed="${sync.enabled}"></button>
      </div>

      <div class="setting-row">
        <div class="setting-copy">
          <div class="setting-title">${esc(t(lang, 'syncCredsLabel'))}</div>
          <div class="setting-desc">${esc(t(lang, 'syncCredsDesc'))}</div>
        </div>
        <button type="button"
          class="switch-pill ${prefs.syncCredentials ? 'is-on' : ''}"
          data-action="toggle-sync-creds"
          aria-pressed="${prefs.syncCredentials}"></button>
      </div>

      <div class="quota-box">
        <div class="quota-top">
          <span>${esc(t(lang, 'syncQuotaLabel'))}</span>
          <span class="mono tabular">${esc(`${formatBytes(sync.bytesUsed)} / ${formatBytes(sync.quotaBytes)} (${pct}%)`)}</span>
        </div>
        <div class="quota-bar">
          <div class="quota-fill ${fillCls}" style="width:${pct}%"></div>
        </div>
        <div class="quota-meta">
          ${esc(t(lang, 'syncChunksInfo', { chunks: sync.chunks, time: lastSyncText }))}
        </div>
      </div>

      ${
        sync.lastError
          ? `<div class="inline-notice is-danger">${icon('alert')}<span>${esc(sync.lastError)}</span></div>`
          : ''
      }

      <div class="page-actions">
        <button type="button" class="primary-btn" data-action="sync-push" ${state.busy ? 'disabled' : ''}>
          ${icon('upload')}
          <span>${esc(t(lang, 'syncPushBtn'))}</span>
        </button>
        <button type="button" class="secondary-btn" data-action="sync-pull" ${state.busy ? 'disabled' : ''}>
          ${icon('download')}
          <span>${esc(t(lang, 'syncPullBtn'))}</span>
        </button>
      </div>
    </section>

    <section class="panel">
      <div>
        <h2 class="panel-title">${esc(t(lang, 'backupTitle'))}</h2>
        <p class="panel-sub">${esc(t(lang, 'backupDesc'))}</p>
      </div>
      <div class="page-actions">
        <button type="button" class="secondary-btn" data-action="export-json">
          ${icon('download')}
          <span>${esc(t(lang, 'exportJsonBtn'))}</span>
        </button>
        <button type="button" class="secondary-btn" data-action="import-json-trigger">
          ${icon('upload')}
          <span>${esc(t(lang, 'importJsonBtn'))}</span>
        </button>
        <input type="file" id="import-json-input" accept="application/json,.json" hidden />
        <button type="button" class="secondary-btn is-danger" data-action="reset-defaults" ${state.busy ? 'disabled' : ''}>
          ${icon('trash')}
          <span>${esc(t(lang, 'resetDefaultsBtn'))}</span>
        </button>
      </div>
    </section>
  `;
}

function renderGeneralTab(lang) {
  const prefs = currentPrefs();
  const accentSwatches = [0, 1, 2, 3, 4, 5]
    .map((idx) => {
      const hex = accentColorHex(idx);
      const active = prefs.accentIndex === idx;
      return `
        <button type="button"
          class="color-swatch ${active ? 'is-active' : ''}"
          style="background:${hex}"
          data-action="set-accent"
          data-accent-index="${idx}"
          title="${esc(t(lang, `accent${idx}`))}">
          ${active ? icon('check') : ''}
        </button>
      `;
    })
    .join('');

  return `
    <div class="page-head">
      <div>
        <h1 class="page-title">${esc(t(lang, 'generalTitle'))}</h1>
        <p class="page-desc">${esc(t(lang, 'generalDesc'))}</p>
      </div>
    </div>

    <section class="panel">
      <div class="setting-row">
        <div class="setting-copy">
          <div class="setting-title">${esc(t(lang, 'generalAutoReloadTitle'))}</div>
          <div class="setting-desc">${esc(t(lang, 'generalAutoReloadDesc'))}</div>
        </div>
        <button type="button"
          class="switch-pill ${prefs.autoReloadOnRuleChange ? 'is-on' : ''}"
          data-action="toggle-auto-reload"
          aria-pressed="${prefs.autoReloadOnRuleChange}"></button>
      </div>

      <div class="setting-row">
        <div class="setting-copy">
          <div class="setting-title">${esc(t(lang, 'generalDefaultMatchTitle'))}</div>
          <div class="setting-desc">${esc(t(lang, 'generalDefaultMatchDesc'))}</div>
        </div>
        <div class="segmented">
          <button type="button" class="segmented-btn ${prefs.defaultMatchType === 'domain-suffix' ? 'is-active' : ''}" data-action="set-default-match" data-value="domain-suffix">${esc(t(lang, 'scopeRoot'))}</button>
          <button type="button" class="segmented-btn ${prefs.defaultMatchType === 'domain' ? 'is-active' : ''}" data-action="set-default-match" data-value="domain">${esc(t(lang, 'scopeHost'))}</button>
        </div>
      </div>

      <div class="setting-row">
        <div class="setting-copy">
          <div class="setting-title">${esc(t(lang, 'generalThemeTitle'))}</div>
        </div>
        <div class="segmented">
          <button type="button" class="segmented-btn ${prefs.themeOverride === 'sync' ? 'is-active' : ''}" data-action="set-theme" data-value="sync">${esc(t(lang, 'generalThemeSync'))}</button>
          <button type="button" class="segmented-btn ${prefs.themeOverride === 'light' ? 'is-active' : ''}" data-action="set-theme" data-value="light">${esc(t(lang, 'generalThemeLight'))}</button>
          <button type="button" class="segmented-btn ${prefs.themeOverride === 'dark' ? 'is-active' : ''}" data-action="set-theme" data-value="dark">${esc(t(lang, 'generalThemeDark'))}</button>
        </div>
      </div>

      <div class="setting-row">
        <div class="setting-copy">
          <div class="setting-title">${esc(t(lang, 'generalAccentTitle'))}</div>
        </div>
        <div class="color-swatches">${accentSwatches}</div>
      </div>

      <div class="setting-row">
        <div class="setting-copy">
          <div class="setting-title">${esc(t(lang, 'generalLangTitle'))}</div>
        </div>
        <div class="segmented">
          <button type="button" class="segmented-btn ${prefs.languageOverride === 'sync' ? 'is-active' : ''}" data-action="set-lang" data-value="sync">${esc(t(lang, 'generalLangSync'))}</button>
          <button type="button" class="segmented-btn ${prefs.languageOverride === 'zh-CN' ? 'is-active' : ''}" data-action="set-lang" data-value="zh-CN">简体中文</button>
          <button type="button" class="segmented-btn ${prefs.languageOverride === 'en' ? 'is-active' : ''}" data-action="set-lang" data-value="en">English</button>
        </div>
      </div>
    </section>
  `;
}

function render() {
  const root = document.getElementById('options-app');
  if (!root || !state.config) return;
  const lang = currentLang();
  document.title = `${t(lang, 'appName')} · ${t(lang, `nav${state.tab === 'autoswitch' ? 'AutoSwitch' : state.tab.charAt(0).toUpperCase() + state.tab.slice(1)}`)}`;

  let contentHtml = '';
  if (state.tab === 'profiles') contentHtml = renderProfilesTab(lang);
  else if (state.tab === 'autoswitch') contentHtml = renderAutoSwitchTab(lang);
  else if (state.tab === 'sync') contentHtml = renderSyncTab(lang);
  else contentHtml = renderGeneralTab(lang);

  const conflictBanner =
    state.proxyControlLevel === 'controlled_by_other_extensions' ||
    state.proxyControlLevel === 'not_controllable'
      ? `<div class="inline-notice is-danger">${icon('shield')}<span>${esc(t(lang, 'conflictNotice'))}</span></div>`
      : '';

  root.innerHTML = `
    ${renderSidebar(lang)}
    <main class="options-main">
      ${conflictBanner}
      ${contentHtml}
    </main>
    <div class="toast ${state.toast ? 'is-visible' : ''} ${state.toast?.isError ? 'is-error' : ''}" role="status">
      <span>${esc(state.toast?.message || '')}</span>
    </div>
  `;
}

window.addEventListener('hashchange', () => {
  state.tab = tabFromHash();
  state.editingProfile = null;
  render();
});

document.addEventListener('input', (event) => {
  const target = event.target;
  if (target instanceof HTMLInputElement && target.matches('[data-rule-list-field]')) {
    const field = target.dataset.ruleListField;
    state.ruleListDraft = {
      url: state.config?.autoSwitch?.ruleList?.url || '',
      format: state.config?.autoSwitch?.ruleList?.format || 'autoproxy',
      profileId: state.config?.autoSwitch?.ruleList?.profileId || BUILTIN_PROFILE_IDS.DIRECT,
      ...(state.ruleListDraft || {}),
      [field]: target.value,
    };
    state.ruleListDraftDirty = true;
    return;
  }
  if (target instanceof HTMLInputElement && target.matches('[data-rule-search]')) {
    state.ruleSearch = target.value;
    const pos = target.selectionStart;
    render();
    const nextInput = document.querySelector('[data-rule-search]');
    if (nextInput) {
      nextInput.focus();
      if (pos !== null) nextInput.setSelectionRange(pos, pos);
    }
  }
});

document.addEventListener('change', async (event) => {
  const target = event.target;
  const lang = currentLang();

  if (target instanceof HTMLInputElement && target.id === 'import-json-input') {
    const file = target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const next = normalizeConfig(parsed);
      await saveUpdatedConfig(next, t(lang, 'toastImported'));
    } catch (error) {
      showToast(`${t(lang, 'toastErrorPrefix')}${error?.message || error}`, true);
    }
    return;
  }

  if (target instanceof HTMLSelectElement && target.matches('[data-rule-list-field]')) {
    const field = target.dataset.ruleListField;
    state.ruleListDraft = {
      url: state.config?.autoSwitch?.ruleList?.url || '',
      format: state.config?.autoSwitch?.ruleList?.format || 'autoproxy',
      profileId: state.config?.autoSwitch?.ruleList?.profileId || BUILTIN_PROFILE_IDS.DIRECT,
      ...(state.ruleListDraft || {}),
      [field]: target.value,
    };
    state.ruleListDraftDirty = true;
    return;
  }

  if (!(target instanceof HTMLSelectElement)) return;
  const action = target.dataset.actionChange;
  if (!action || !state.config) return;

  if (action === 'set-auto-default') {
    const next = normalizeConfig({
      ...state.config,
      autoSwitch: { ...state.config.autoSwitch, defaultProfileId: target.value },
    });
    await saveUpdatedConfig(next, t(lang, 'toastSaved'));
  } else if (action === 'set-rule-target') {
    const ruleId = target.dataset.ruleId;
    const nextRules = state.config.autoSwitch.rules.map((r) =>
      r.id === ruleId ? { ...r, profileId: target.value } : r
    );
    const next = normalizeConfig({
      ...state.config,
      autoSwitch: { ...state.config.autoSwitch, rules: nextRules },
    });
    await saveUpdatedConfig(next, t(lang, 'toastSaved'));
  }
});

document.addEventListener('submit', async (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement) || !state.config) return;
  const lang = currentLang();

  if (form.id === 'profile-editor-form' && state.editingProfile) {
    event.preventDefault();
    const fd = new FormData(form);
    const draft = state.editingProfile;
    const updated =
      draft.kind === 'pac'
        ? {
            id: draft.id,
            name: String(fd.get('name') || '').trim() || 'PAC',
            kind: 'pac',
            pacUrl: String(fd.get('pacUrl') || '').trim(),
            pacScript: String(fd.get('pacScript') || ''),
            colorIndex: draft.colorIndex ?? 0,
          }
        : {
            id: draft.id,
            name: String(fd.get('name') || '').trim() || 'Proxy',
            kind: 'fixed',
            scheme: String(fd.get('scheme') || 'http'),
            host: String(fd.get('host') || '127.0.0.1').trim(),
            port: Number(fd.get('port')) || 7890,
            username: String(fd.get('username') || ''),
            password: String(fd.get('password') || ''),
            bypassList: sanitizeBypassList(String(fd.get('bypassList') || '')),
            colorIndex: draft.colorIndex ?? 0,
          };

    const exists = state.config.profiles.some((p) => p.id === updated.id);
    const nextProfiles = exists
      ? state.config.profiles.map((p) => (p.id === updated.id ? updated : p))
      : [...state.config.profiles, updated];
    state.editingProfile = null;
    await saveUpdatedConfig({ ...state.config, profiles: nextProfiles }, t(lang, 'toastSaved'));
  } else if (form.id === 'add-rule-form') {
    event.preventDefault();
    const fd = new FormData(form);
    const matchType = String(fd.get('matchType') || 'domain-suffix');
    const pattern = String(fd.get('pattern') || '').trim();
    const profileId = String(fd.get('profileId') || BUILTIN_PROFILE_IDS.DIRECT);
    if (!pattern) return;

    const nextRules = [
      {
        id: generateId('rule'),
        enabled: true,
        matchType,
        pattern,
        profileId,
      },
      ...state.config.autoSwitch.rules,
    ];
    state.newRule = { matchType, pattern: '', profileId };
    await saveUpdatedConfig(
      { ...state.config, autoSwitch: { ...state.config.autoSwitch, rules: nextRules } },
      t(lang, 'toastSaved')
    );
  }
});

document.addEventListener('click', async (event) => {
  const btn = event.target.closest('[data-action]');
  if (!btn || !state.config) return;
  const action = btn.dataset.action;
  const lang = currentLang();

  switch (action) {
    case 'switch-tab': {
      const nextTab = btn.dataset.tab;
      if (VALID_TABS.includes(nextTab)) {
        state.tab = nextTab;
        state.editingProfile = null;
        window.location.hash = nextTab;
        render();
      }
      break;
    }
    case 'new-fixed-profile':
      state.editingProfile = {
        _isNew: true,
        id: generateId('proxy'),
        name: `Proxy ${state.config.profiles.length + 1}`,
        kind: 'fixed',
        scheme: 'http',
        host: '127.0.0.1',
        port: 7890,
        username: '',
        password: '',
        bypassList: [...DEFAULT_BYPASS_LIST],
        colorIndex: state.config.profiles.length % 6,
      };
      render();
      break;
    case 'new-pac-profile':
      state.editingProfile = {
        _isNew: true,
        id: generateId('pac'),
        name: `PAC ${state.config.profiles.length + 1}`,
        kind: 'pac',
        pacUrl: '',
        pacScript: 'function FindProxyForURL(url, host) {\n  return "DIRECT";\n}',
        colorIndex: 2,
      };
      render();
      break;
    case 'edit-profile': {
      const p = getProfileById(state.config, btn.dataset.profileId);
      if (!p) break;
      state.editingProfile = { ...p, _isNew: false, bypassList: [...(p.bypassList || [])] };
      render();
      break;
    }
    case 'cancel-profile-edit':
      state.editingProfile = null;
      render();
      break;
    case 'draft-color':
      if (state.editingProfile) {
        state.editingProfile.colorIndex = Number(btn.dataset.colorIndex) || 0;
        render();
      }
      break;
    case 'draft-port': {
      const portInput = document.querySelector('#profile-editor-form input[name="port"]');
      if (portInput) portInput.value = btn.dataset.port || '7890';
      break;
    }
    case 'activate-profile': {
      const profileId = btn.dataset.profileId;
      if (!profileId) break;
      const p = getProfileById(state.config, profileId);
      await saveUpdatedConfig(
        { ...state.config, activeProfileId: profileId },
        t(lang, 'toastModeSwitched', { mode: p?.name || profileId })
      );
      break;
    }
    case 'delete-profile': {
      const profileId = btn.dataset.profileId;
      const p = getProfileById(state.config, profileId);
      if (!p) break;
      if (!window.confirm(t(lang, 'deleteProfileConfirm', { name: p.name }))) break;
      const nextProfiles = state.config.profiles.filter((item) => item.id !== profileId);
      if (state.editingProfile?.id === profileId) state.editingProfile = null;
      await saveUpdatedConfig({ ...state.config, profiles: nextProfiles }, t(lang, 'toastSaved'));
      break;
    }
    case 'toggle-batch-import':
      state.batchOpen = !state.batchOpen;
      render();
      break;
    case 'confirm-batch-import': {
      const textarea = document.getElementById('batch-rules-textarea');
      const form = document.getElementById('add-rule-form');
      const targetSelect = form?.querySelector('select[name="profileId"]');
      const profileId = targetSelect?.value || state.newRule.profileId || BUILTIN_PROFILE_IDS.DIRECT;
      const lines = String(textarea?.value || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#') && !l.startsWith('!'));
      if (lines.length === 0) break;

      const added = lines.map((line) => {
        let matchType = 'domain-suffix';
        let pattern = line;
        if (line.includes('/') || isIpAddress(line)) {
          matchType = 'cidr';
        } else if (line.startsWith('*.')) {
          matchType = 'domain-suffix';
          pattern = line.slice(2);
        } else if (line.includes('*') || line.includes('?')) {
          matchType = 'wildcard';
        }
        return {
          id: generateId('rule'),
          enabled: true,
          matchType,
          pattern,
          profileId,
        };
      });
      state.batchOpen = false;
      await saveUpdatedConfig(
        {
          ...state.config,
          autoSwitch: {
            ...state.config.autoSwitch,
            rules: [...added, ...state.config.autoSwitch.rules],
          },
        },
        t(lang, 'toastSaved')
      );
      break;
    }
    case 'toggle-rule-enabled': {
      const ruleId = btn.dataset.ruleId;
      const nextRules = state.config.autoSwitch.rules.map((r) =>
        r.id === ruleId ? { ...r, enabled: !r.enabled } : r
      );
      await saveUpdatedConfig(
        { ...state.config, autoSwitch: { ...state.config.autoSwitch, rules: nextRules } },
        null
      );
      break;
    }
    case 'move-rule-up':
    case 'move-rule-down': {
      const idx = Number(btn.dataset.index);
      const nextRules = [...state.config.autoSwitch.rules];
      const swapIdx = action === 'move-rule-up' ? idx - 1 : idx + 1;
      if (swapIdx < 0 || swapIdx >= nextRules.length) break;
      [nextRules[idx], nextRules[swapIdx]] = [nextRules[swapIdx], nextRules[idx]];
      await saveUpdatedConfig(
        { ...state.config, autoSwitch: { ...state.config.autoSwitch, rules: nextRules } },
        null
      );
      break;
    }
    case 'delete-rule': {
      const ruleId = btn.dataset.ruleId;
      const nextRules = state.config.autoSwitch.rules.filter((r) => r.id !== ruleId);
      await saveUpdatedConfig(
        { ...state.config, autoSwitch: { ...state.config.autoSwitch, rules: nextRules } },
        t(lang, 'toastSaved')
      );
      break;
    }
    case 'toggle-rule-list': {
      const url = (state.ruleListDraft?.url ?? document.getElementById('rule-list-url')?.value ?? state.config.autoSwitch.ruleList.url ?? '').trim();
      const format = state.ruleListDraft?.format ?? document.getElementById('rule-list-format')?.value ?? state.config.autoSwitch.ruleList.format;
      const profileId = state.ruleListDraft?.profileId ?? document.getElementById('rule-list-target')?.value ?? state.config.autoSwitch.ruleList.profileId;
      const next = {
        ...state.config,
        autoSwitch: {
          ...state.config.autoSwitch,
          ruleList: {
            ...state.config.autoSwitch.ruleList,
            enabled: !state.config.autoSwitch.ruleList.enabled,
            url,
            format,
            profileId,
          },
        },
      };
      state.ruleListDraftDirty = false;
      await saveUpdatedConfig(next, t(lang, 'toastSaved'));
      break;
    }
    case 'save-rule-list-settings': {
      const url = (state.ruleListDraft?.url ?? document.getElementById('rule-list-url')?.value ?? '').trim();
      const format = state.ruleListDraft?.format ?? document.getElementById('rule-list-format')?.value ?? 'autoproxy';
      const profileId = state.ruleListDraft?.profileId ?? document.getElementById('rule-list-target')?.value ?? BUILTIN_PROFILE_IDS.DIRECT;
      const next = {
        ...state.config,
        autoSwitch: {
          ...state.config.autoSwitch,
          ruleList: {
            ...state.config.autoSwitch.ruleList,
            url,
            format,
            profileId,
          },
        },
      };
      state.ruleListDraftDirty = false;
      await saveUpdatedConfig(next, t(lang, 'toastSaved'));
      break;
    }
    case 'toggle-rule-list-preview':
      state.ruleListPreviewOpen = !state.ruleListPreviewOpen;
      render();
      break;
    case 'update-rule-list': {
      if (state.updatingRuleList) break;
      const url = (state.ruleListDraft?.url ?? document.getElementById('rule-list-url')?.value ?? '').trim();
      const format = state.ruleListDraft?.format ?? document.getElementById('rule-list-format')?.value ?? 'autoproxy';
      const profileId = state.ruleListDraft?.profileId ?? document.getElementById('rule-list-target')?.value ?? BUILTIN_PROFILE_IDS.DIRECT;
      state.ruleListDraft = { url, format, profileId };
      state.ruleListDraftDirty = true;
      state.ruleListError = '';
      state.updatingRuleList = true;
      render();
      try {
        const res = await sendMessage('update_rule_list', {
          url,
          format,
          profileId,
          enableOnSuccess: true,
        });
        state.config = res.config || state.config;
        state.syncStatus = res.syncStatus || state.syncStatus;
        state.ruleListInfo = res.ruleListInfo || state.ruleListInfo;
        state.ruleListDraftDirty = false;
        state.ruleListError = '';
        showToast(t(lang, 'toastRuleListUpdated', { count: res.count }));
      } catch (error) {
        const errMsg = error?.message || String(error);
        state.ruleListError = errMsg;
        showToast(`${t(lang, 'toastErrorPrefix')}${errMsg}`, true);
      } finally {
        state.updatingRuleList = false;
        render();
      }
      break;
    }
    case 'toggle-sync-enabled': {
      const nextEnabled = !(state.syncStatus?.enabled !== false);
      try {
        const res = await sendMessage('set_sync_enabled', { enabled: nextEnabled });
        state.syncStatus = res.syncStatus;
        showToast(t(lang, 'toastSaved'));
      } catch (error) {
        showToast(`${t(lang, 'toastErrorPrefix')}${error?.message || error}`, true);
      }
      render();
      break;
    }
    case 'toggle-sync-creds': {
      const next = {
        ...state.config,
        prefs: { ...currentPrefs(), syncCredentials: !currentPrefs().syncCredentials },
      };
      await saveUpdatedConfig(next, t(lang, 'toastSaved'));
      break;
    }
    case 'sync-push': {
      state.busy = true;
      render();
      try {
        const res = await sendMessage('sync_push', {});
        state.syncStatus = res.syncStatus;
        showToast(t(lang, 'toastSyncedPush'));
      } catch (error) {
        showToast(`${t(lang, 'toastErrorPrefix')}${error?.message || error}`, true);
      } finally {
        state.busy = false;
        render();
      }
      break;
    }
    case 'sync-pull': {
      state.busy = true;
      render();
      try {
        const res = await sendMessage('sync_pull', {});
        state.config = res.config;
        state.syncStatus = res.syncStatus;
        applyThemeAndAccent();
        showToast(t(lang, 'toastSyncedPull'));
      } catch (error) {
        showToast(`${t(lang, 'toastErrorPrefix')}${error?.message || error}`, true);
      } finally {
        state.busy = false;
        render();
      }
      break;
    }
    case 'export-json': {
      const blob = new Blob([JSON.stringify(state.config, null, 2)], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const stamp = new Date().toISOString().slice(0, 10);
      a.href = url;
      a.download = `peko-switch-backup-${stamp}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      break;
    }
    case 'import-json-trigger': {
      const input = document.getElementById('import-json-input');
      if (input) {
        input.value = '';
        input.click();
      }
      break;
    }
    case 'reset-defaults': {
      if (!window.confirm(t(lang, 'resetConfirm'))) break;
      state.busy = true;
      render();
      try {
        const res = await sendMessage('reset_defaults', {});
        state.config = res.config;
        state.syncStatus = res.syncStatus;
        state.editingProfile = null;
        applyThemeAndAccent();
        showToast(t(lang, 'toastReset'));
      } catch (error) {
        showToast(`${t(lang, 'toastErrorPrefix')}${error?.message || error}`, true);
      } finally {
        state.busy = false;
        render();
      }
      break;
    }
    case 'toggle-auto-reload':
      await saveUpdatedConfig(
        {
          ...state.config,
          prefs: {
            ...currentPrefs(),
            autoReloadOnRuleChange: !currentPrefs().autoReloadOnRuleChange,
          },
        },
        null
      );
      break;
    case 'set-default-match':
      await saveUpdatedConfig(
        {
          ...state.config,
          prefs: { ...currentPrefs(), defaultMatchType: btn.dataset.value || 'domain-suffix' },
        },
        null
      );
      break;
    case 'set-theme':
      await saveUpdatedConfig(
        {
          ...state.config,
          prefs: { ...currentPrefs(), themeOverride: btn.dataset.value || 'sync' },
        },
        null
      );
      break;
    case 'set-accent':
      await saveUpdatedConfig(
        {
          ...state.config,
          prefs: { ...currentPrefs(), accentIndex: Number(btn.dataset.accentIndex) || 0 },
        },
        null
      );
      break;
    case 'set-lang':
      await saveUpdatedConfig(
        {
          ...state.config,
          prefs: { ...currentPrefs(), languageOverride: btn.dataset.value || 'sync' },
        },
        null
      );
      break;
  }
});

if (chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'ps_config_updated' && !state.updatingRuleList && !state.busy) {
      refreshState();
    }
  });
}

refreshState();
