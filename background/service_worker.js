import { accentColorHex, drawToolbarIcon } from '../shared/brand.js';
import {
  extractHostFromUrl,
  isInspectableUrl,
  resolveActionMode,
} from '../shared/domain.js';
import {
  BUILTIN_PROFILE_IDS,
  buildChromeProxyConfig,
  createDefaultConfig,
  evaluateRouting,
  findExactAutoSwitchRule,
  getFixedProfiles,
  getProfileById,
  normalizeConfig,
  parseRuleList,
  removeAutoSwitchRuleById,
  upsertAutoSwitchRule,
} from '../shared/proxy.js';
import {
  SYNC_CHUNK_PREFIX,
  SYNC_META_KEY,
  getRuleListCache,
  getSyncState,
  getSyncStatusSummary,
  loadConfig,
  pullConfigFromSync,
  saveConfig,
  setRuleListCache,
  setSyncState,
  writeConfigToSync,
} from '../shared/sync_storage.js';

const MAX_HOSTS_PER_TAB = 100;
const OVERLAY_TOKEN_TTL_MS = 30 * 60 * 1000;
const NATIVE_POPUP_PATH = 'popup.html';

/** @type {Map<number, Map<string, { count: number, failed: boolean, lastSeen: number }>>} */
const tabHosts = new Map();
/** @type {Map<number, { host: string, error: string, timestamp: number }>} */
const tabMainErrors = new Map();
/** @type {Map<string, { tabId: number, createdAt: number }>} */
const overlayTokens = new Map();
/** @type {Map<number, string>} */
const tabOverlayFallbackUrls = new Map();
/** @type {Map<string, number>} */
const authAttempts = new Map();

let currentConfig = null;
let currentRuleListCache = null;
let initPromise = null;
let badgeUpdateTimer = null;
let syncPullTimer = null;
let lastProxyError = '';
let ruleListHydrating = false;

function needsRuleListHydration(config, cache) {
  const rl = config?.autoSwitch?.ruleList;
  if (!rl?.enabled || !rl.url || !/^https?:\/\//i.test(rl.url)) return false;
  if (!cache || !cache.fetchedAt) return true;
  return cache.url !== rl.url || cache.format !== rl.format;
}

function hydrateRuleListInBackground(config) {
  if (ruleListHydrating || !needsRuleListHydration(config, currentRuleListCache)) return;
  const rl = config.autoSwitch.ruleList;
  ruleListHydrating = true;
  fetchAndCacheRuleList(rl.url, rl.format)
    .then(async () => {
      await applyProxySettings(currentConfig || config, currentRuleListCache);
      scheduleBadgeRefresh(40);
      notifyUiConfigUpdated();
    })
    .catch(() => {
      // Best-effort hydration on startup/sync; user can retry manually in Options.
    })
    .finally(() => {
      ruleListHydrating = false;
    });
}

async function ensureInitialized() {
  if (currentConfig) return currentConfig;
  if (!initPromise) {
    initPromise = (async () => {
      const [{ config }, cache] = await Promise.all([loadConfig(), getRuleListCache()]);
      currentConfig = config;
      currentRuleListCache = cache;
      await applyProxySettings(currentConfig, currentRuleListCache);
      hydrateRuleListInBackground(currentConfig);
      return currentConfig;
    })().finally(() => {
      initPromise = null;
    });
  }
  return initPromise;
}

async function getProxyControlLevel() {
  if (!chrome.proxy?.settings?.get) return 'controllable_by_this_extension';
  try {
    const details = await chrome.proxy.settings.get({});
    return details?.levelOfControl || 'controllable_by_this_extension';
  } catch {
    return 'controllable_by_this_extension';
  }
}

async function applyProxySettings(config, ruleListCache = currentRuleListCache) {
  if (!chrome.proxy?.settings?.set) return;
  lastProxyError = '';
  const proxyConfig = buildChromeProxyConfig(config, ruleListCache);
  try {
    await chrome.proxy.settings.set({
      value: proxyConfig,
      scope: 'regular',
    });
  } catch (error) {
    lastProxyError = error?.message || String(error);
  }
}

function notifyUiConfigUpdated() {
  try {
    const maybe = chrome.runtime.sendMessage({ type: 'ps_config_updated' });
    if (maybe && typeof maybe.catch === 'function') {
      maybe.catch(() => {});
    }
  } catch {
    // No active listeners.
  }
}

if (chrome.proxy?.onProxyError) {
  chrome.proxy.onProxyError.addListener((details) => {
    lastProxyError = details?.error || details?.details || 'Proxy error';
    scheduleBadgeRefresh(100);
  });
}

// Live Chrome Sync reconciliation when another device updates chrome.storage.sync.
if (chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'sync') return;
    const touchesSyncKeys = Object.keys(changes).some(
      (k) => k === SYNC_META_KEY || k.startsWith(SYNC_CHUNK_PREFIX)
    );
    if (!touchesSyncKeys) return;

    clearTimeout(syncPullTimer);
    syncPullTimer = setTimeout(async () => {
      const syncState = await getSyncState();
      if (!syncState.enabled) return;
      const newMeta = changes[SYNC_META_KEY]?.newValue;
      if (newMeta && newMeta.clientId === syncState.clientId) {
        return; // Echo of our own write.
      }
      const pulled = await pullConfigFromSync();
      if (pulled.ok && pulled.config) {
        currentConfig = pulled.config;
        await applyProxySettings(currentConfig, currentRuleListCache);
        hydrateRuleListInBackground(currentConfig);
        scheduleBadgeRefresh(50);
        notifyUiConfigUpdated();
      }
    }, 150);
  });
}

// Proxy authentication handler for fixed HTTP/HTTPS proxy servers with credentials.
if (chrome.webRequest?.onAuthRequired) {
  try {
    chrome.webRequest.onAuthRequired.addListener(
      (details, callback) => {
        if (!details.isProxy || !currentConfig) {
          callback({});
          return;
        }
        const attempts = authAttempts.get(details.requestId) || 0;
        if (attempts >= 2) {
          authAttempts.delete(details.requestId);
          callback({});
          return;
        }
        authAttempts.set(details.requestId, attempts + 1);
        if (authAttempts.size > 200) {
          const oldest = authAttempts.keys().next().value;
          if (oldest !== undefined) authAttempts.delete(oldest);
        }

        const cHost = String(details.challenger?.host || '').toLowerCase();
        const cPort = Number(details.challenger?.port);
        const candidates = getFixedProfiles(currentConfig).filter(
          (p) => p.username && p.host.toLowerCase() === cHost && Number(p.port) === cPort
        );
        const activeMatch = candidates.find((p) => p.id === currentConfig.activeProfileId);
        const matched = activeMatch || candidates[0];
        if (matched) {
          callback({
            authCredentials: {
              username: matched.username,
              password: matched.password || '',
            },
          });
        } else {
          callback({});
        }
      },
      { urls: ['<all_urls>'] },
      ['asyncBlocking']
    );
  } catch {
    // Ignore if asyncBlocking is unsupported in restricted browser environments.
  }
}

function recordTabHost(tabId, url, failed = false) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  const host = extractHostFromUrl(url);
  if (!host) return;
  let map = tabHosts.get(tabId);
  if (!map) {
    map = new Map();
    tabHosts.set(tabId, map);
  }
  const existing = map.get(host);
  if (existing) {
    existing.count += 1;
    if (failed) existing.failed = true;
    existing.lastSeen = Date.now();
  } else {
    if (map.size >= MAX_HOSTS_PER_TAB) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) map.delete(oldestKey);
    }
    map.set(host, { count: 1, failed, lastSeen: Date.now() });
  }
}

function getTabSubHosts(tabId, mainHost) {
  const map = tabHosts.get(tabId);
  if (!map) return [];
  const hosts = [];
  for (const [host, meta] of map.entries()) {
    if (host !== mainHost) {
      hosts.push({ host, count: meta.count, failed: meta.failed });
    }
  }
  return hosts;
}

function getTabFailedHosts(tabId) {
  const map = tabHosts.get(tabId);
  if (!map) return [];
  const failed = [];
  for (const [host, meta] of map.entries()) {
    if (meta.failed) failed.push(host);
  }
  return failed;
}

if (chrome.webRequest) {
  chrome.webRequest.onBeforeRequest.addListener(
    (details) => {
      if (details.tabId < 0) return;
      if (details.type === 'main_frame') {
        tabHosts.set(details.tabId, new Map());
        tabMainErrors.delete(details.tabId);
        tabOverlayFallbackUrls.delete(details.tabId);
        recordTabHost(details.tabId, details.url, false);
        if (!details.documentLifecycle || details.documentLifecycle === 'active') {
          syncTabActionPopup(details.tabId, details.url);
        }
      } else {
        recordTabHost(details.tabId, details.url, false);
      }
    },
    { urls: ['<all_urls>'] }
  );

  chrome.webRequest.onErrorOccurred.addListener(
    (details) => {
      if (details.tabId < 0) return;
      if (details.error === 'net::ERR_ABORTED') return;
      recordTabHost(details.tabId, details.url, true);
      if (details.type === 'main_frame') {
        const host = extractHostFromUrl(details.url);
        if (host) {
          tabMainErrors.set(details.tabId, {
            host,
            error: details.error || 'net::ERR_FAILED',
            timestamp: Date.now(),
          });
          syncTabActionPopup(details.tabId, details.url);
          scheduleBadgeRefresh(50);
        }
      }
    },
    { urls: ['<all_urls>'] }
  );
}

function pruneOverlayTokens() {
  const now = Date.now();
  for (const [token, entry] of overlayTokens.entries()) {
    if (now - entry.createdAt > OVERLAY_TOKEN_TTL_MS) {
      overlayTokens.delete(token);
    }
  }
}

function revokeOverlayTokensForTab(tabId) {
  if (typeof tabId !== 'number') return;
  for (const [token, entry] of overlayTokens.entries()) {
    if (entry.tabId === tabId) {
      overlayTokens.delete(token);
    }
  }
}

function revokeOverlayToken(token, senderTabId = null) {
  if (typeof token !== 'string' || !token) return;
  const entry = overlayTokens.get(token);
  if (!entry) return;
  if (senderTabId !== null && senderTabId !== undefined && entry.tabId !== senderTabId) {
    return;
  }
  overlayTokens.delete(token);
}

function issueOverlayToken(tabId) {
  pruneOverlayTokens();
  revokeOverlayTokensForTab(tabId);
  const token = crypto.randomUUID();
  overlayTokens.set(token, { tabId, createdAt: Date.now() });
  return token;
}

function parseOverlaySender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) {
    return { valid: false, isOverlay: false };
  }
  if (!sender.url) {
    return { valid: true, isOverlay: false };
  }
  try {
    const parsed = new URL(sender.url);
    if (parsed.searchParams.get('mode') === 'overlay') {
      pruneOverlayTokens();
      const token = parsed.searchParams.get('token');
      const entry = token ? overlayTokens.get(token) : null;
      const valid = Boolean(
        entry && typeof sender.tab?.id === 'number' && entry.tabId === sender.tab.id
      );
      return { valid, isOverlay: true };
    }
    return { valid: true, isOverlay: false };
  } catch {
    return { valid: false, isOverlay: false };
  }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  tabHosts.delete(tabId);
  tabMainErrors.delete(tabId);
  tabOverlayFallbackUrls.delete(tabId);
  revokeOverlayTokensForTab(tabId);
});

function hasMainErrorForTab(tabId, url) {
  if (typeof tabId !== 'number') return false;
  const mainError = tabMainErrors.get(tabId);
  if (!mainError) return false;
  const host = extractHostFromUrl(url);
  return Boolean(host && mainError.host === host);
}

function hasOverlayFallbackForTab(tabId, url) {
  if (typeof tabId !== 'number' || !url) return false;
  return tabOverlayFallbackUrls.get(tabId) === url;
}

async function setTabActionPopup(tabId, popup) {
  if (typeof tabId !== 'number' || !chrome.action?.setPopup) return;
  try {
    await chrome.action.setPopup({ tabId, popup });
  } catch {
    // Tab may have closed while updating action popup.
  }
}

async function syncTabActionPopup(tabId, url) {
  if (typeof tabId !== 'number') return 'popup';
  const mode = resolveActionMode(url, {
    hasMainError: hasMainErrorForTab(tabId, url),
    injectionFailed: hasOverlayFallbackForTab(tabId, url),
  });
  await setTabActionPopup(tabId, mode === 'popup' ? NATIVE_POPUP_PATH : '');
  return mode;
}

async function enableNativePopupAndOpen(tab) {
  if (!tab?.id) return;
  await setTabActionPopup(tab.id, NATIVE_POPUP_PATH);
  if (chrome.action?.openPopup) {
    try {
      if (typeof tab.windowId === 'number') {
        await chrome.action.openPopup({ windowId: tab.windowId });
      } else {
        await chrome.action.openPopup();
      }
    } catch {
      // Older Chromium or expired user gesture; popup stays bound for the next click.
    }
  }
}

async function syncActiveTabsPopup() {
  if (!chrome.tabs?.query) return;
  try {
    const tabs = await chrome.tabs.query({ active: true });
    await Promise.all(
      tabs
        .filter((tab) => typeof tab?.id === 'number')
        .map((tab) => syncTabActionPopup(tab.id, tab.url || ''))
    );
  } catch {
    // Ignore query failures during startup.
  }
}

async function toggleOverlayInTab(tab) {
  const ping = await chrome.tabs
    .sendMessage(tab.id, { type: 'ps_overlay_ping' })
    .catch(() => null);
  if (ping?.open) {
    await chrome.tabs.sendMessage(tab.id, { type: 'ps_overlay_close' }).catch(() => {});
    revokeOverlayTokensForTab(tab.id);
    return;
  }

  if (!ping?.ok) {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content/overlay.js'],
    });
  }

  const token = issueOverlayToken(tab.id);
  const opened = await chrome.tabs.sendMessage(tab.id, {
    type: 'ps_overlay_open',
    token,
    tabId: tab.id,
  });
  if (!opened?.ok) {
    revokeOverlayTokensForTab(tab.id);
    throw new Error(opened?.error || 'Failed to open overlay');
  }
}

if (chrome.action?.onClicked) {
  chrome.action.onClicked.addListener(async (tab) => {
    if (!tab?.id) return;
    const url = tab.url || '';
    const mode = resolveActionMode(url, {
      hasMainError: hasMainErrorForTab(tab.id, url),
      injectionFailed: hasOverlayFallbackForTab(tab.id, url),
    });
    if (mode === 'popup') {
      await enableNativePopupAndOpen(tab);
      return;
    }
    try {
      await toggleOverlayInTab(tab);
    } catch {
      tabOverlayFallbackUrls.set(tab.id, url);
      await enableNativePopupAndOpen(tab);
    }
  });
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab) return tab;
  const [normalTab] = await chrome.tabs.query({ active: true, windowType: 'normal' });
  return normalTab || null;
}

function buildActionImageData(status, colorOverride = null) {
  if (typeof OffscreenCanvas === 'undefined') return null;
  const imageData = {};
  for (const size of [16, 32]) {
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    drawToolbarIcon(ctx, size, status, colorOverride);
    imageData[size] = ctx.getImageData(0, 0, size, size);
  }
  return imageData;
}

async function setActionIndicator(tabId, status, badgeText, badgeColor, title, colorOverride = null) {
  try {
    const imageData = buildActionImageData(status, colorOverride);
    if (imageData && chrome.action.setIcon) {
      await chrome.action.setIcon({ tabId, imageData });
    }
    await chrome.action.setBadgeText({ tabId, text: badgeText });
    if (badgeColor) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: badgeColor });
    }
    if (chrome.action.setBadgeTextColor) {
      await chrome.action.setBadgeTextColor({ tabId, color: '#ffffff' });
    }
    if (title) {
      await chrome.action.setTitle({ tabId, title });
    }
  } catch {
    // Tab may have closed while updating toolbar state.
  }
}

async function refreshActiveTabBadge() {
  const config = await ensureInitialized();
  const tab = await getActiveTab();
  if (!tab?.id) return;
  const tabId = tab.id;
  const url = tab.url || '';
  const inspectable = isInspectableUrl(url);
  const host = inspectable ? extractHostFromUrl(url) : null;
  await syncTabActionPopup(tabId, url);

  const controlLevel = await getProxyControlLevel();
  if (
    controlLevel === 'controlled_by_other_extensions' ||
    controlLevel === 'not_controllable'
  ) {
    await setActionIndicator(
      tabId,
      'conflict',
      '!',
      '#c82626',
      'Peko Switch · 代理被其他扩展接管'
    );
    return;
  }

  if (host) {
    const mainError = tabMainErrors.get(tabId);
    const failedHosts = getTabFailedHosts(tabId);
    const mainFailed = Boolean(
      (mainError && mainError.host === host) || failedHosts.includes(host)
    );
    if (mainFailed) {
      await setActionIndicator(
        tabId,
        'failed',
        '!',
        '#d97706',
        `${host} 无法访问 · 点击切换代理或直连`
      );
      return;
    }

    const route = evaluateRouting(config, url, host, currentRuleListCache);
    if (route.verdict === 'direct') {
      await setActionIndicator(tabId, 'direct', 'D', '#167940', `${host} · 直连`);
    } else if (route.verdict === 'system') {
      await setActionIndicator(tabId, 'system', 'S', '#6e6e73', `${host} · 系统代理`);
    } else if (route.verdict === 'reject') {
      await setActionIndicator(tabId, 'reject', '×', '#c82626', `${host} · 已拦截`);
    } else if (route.verdict === 'pac') {
      const color = accentColorHex(route.profile?.colorIndex ?? 2);
      await setActionIndicator(
        tabId,
        'pac',
        'PAC',
        color,
        `${host} · PAC (${route.profileName})`,
        color
      );
    } else {
      const color = accentColorHex(route.profile?.colorIndex ?? 0);
      await setActionIndicator(
        tabId,
        'proxy',
        'P',
        color,
        `${host} · 代理 (${route.profileName})`,
        color
      );
    }
    return;
  }

  // Non-web tab: reflect active global profile
  const activeId = config.activeProfileId;
  if (activeId === BUILTIN_PROFILE_IDS.DIRECT) {
    await setActionIndicator(tabId, 'direct', 'D', '#167940', 'Peko Switch · 直连');
  } else if (activeId === BUILTIN_PROFILE_IDS.SYSTEM) {
    await setActionIndicator(tabId, 'system', 'S', '#6e6e73', 'Peko Switch · 系统代理');
  } else if (activeId === BUILTIN_PROFILE_IDS.AUTO_SWITCH) {
    await setActionIndicator(tabId, 'auto', 'A', '#0066cc', 'Peko Switch · 自动切换');
  } else {
    const profile = getProfileById(config, activeId);
    const color = accentColorHex(profile?.colorIndex ?? 0);
    if (profile?.kind === 'pac') {
      await setActionIndicator(tabId, 'pac', 'PAC', color, `Peko Switch · ${profile.name}`, color);
    } else {
      await setActionIndicator(
        tabId,
        'proxy',
        'P',
        color,
        `Peko Switch · ${profile?.name || '代理'}`,
        color
      );
    }
  }
}

function scheduleBadgeRefresh(delayMs = 150) {
  clearTimeout(badgeUpdateTimer);
  badgeUpdateTimer = setTimeout(() => {
    refreshActiveTabBadge();
  }, delayMs);
}

chrome.tabs.onActivated.addListener(({ tabId }) => {
  chrome.tabs
    .get(tabId)
    .then((tab) => {
      if (tab?.id !== undefined) {
        return syncTabActionPopup(tab.id, tab.url || '');
      }
    })
    .catch(() => {});
  scheduleBadgeRefresh(60);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url !== undefined) {
    const nextHost = extractHostFromUrl(changeInfo.url);
    const prevError = tabMainErrors.get(tabId);
    if (prevError && prevError.host !== nextHost) {
      tabMainErrors.delete(tabId);
    }
    if (tabOverlayFallbackUrls.get(tabId) !== changeInfo.url) {
      tabOverlayFallbackUrls.delete(tabId);
    }
    syncTabActionPopup(tabId, changeInfo.url);
  } else if (changeInfo.status === 'complete' && tab) {
    syncTabActionPopup(tabId, tab.url || '');
  }
  if (tab?.active && (changeInfo.url || changeInfo.status === 'complete')) {
    scheduleBadgeRefresh(120);
  }
});

if (chrome.runtime?.onInstalled) {
  chrome.runtime.onInstalled.addListener(() => {
    ensureInitialized().then(() => {
      syncActiveTabsPopup();
      scheduleBadgeRefresh(50);
    });
  });
}

if (chrome.runtime?.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    ensureInitialized().then(() => {
      syncActiveTabsPopup();
      scheduleBadgeRefresh(50);
    });
  });
}

function summarizeRuleListCache(cache, config) {
  const rlCfg = config?.autoSwitch?.ruleList;
  const cacheMatches = Boolean(
    cache &&
      cache.fetchedAt &&
      (!rlCfg?.url || (cache.url === rlCfg.url && cache.format === rlCfg.format))
  );
  if (!cacheMatches) {
    return {
      cachedCount: 0,
      domainCount: 0,
      exceptionCount: 0,
      wildcardCount: 0,
      fetchedAt: 0,
      url: '',
      sample: [],
    };
  }
  const domains = Array.isArray(cache.domains) ? cache.domains : [];
  const exceptions = Array.isArray(cache.exceptions) ? cache.exceptions : [];
  const wildcards = Array.isArray(cache.wildcards) ? cache.wildcards : [];
  return {
    cachedCount: domains.length + wildcards.length,
    domainCount: domains.length,
    exceptionCount: exceptions.length,
    wildcardCount: wildcards.length,
    fetchedAt: cache.fetchedAt || 0,
    url: cache.url || '',
    sample: [...domains.slice(0, 60), ...wildcards.slice(0, 20)],
  };
}

async function resolveTargetTab(requestedTabId = null) {
  if (Number.isInteger(requestedTabId)) {
    const specific = await chrome.tabs.get(requestedTabId).catch(() => null);
    if (specific) return specific;
  }
  return await getActiveTab();
}

async function buildInspectState(requestedTabId = null) {
  const config = await ensureInitialized();
  const tab = await resolveTargetTab(requestedTabId);
  const url = tab?.url || '';
  const inspectable = isInspectableUrl(url);
  const host = inspectable ? extractHostFromUrl(url) : null;
  const failedHosts = tab?.id ? getTabFailedHosts(tab.id) : [];
  const mainError = tab?.id ? tabMainErrors.get(tab.id) || null : null;

  const site = host ? evaluateRouting(config, url, host, currentRuleListCache) : null;
  const rawSubHosts = tab?.id && host ? getTabSubHosts(tab.id, host) : [];
  const subHosts = rawSubHosts.map((item) => {
    const route = evaluateRouting(config, `https://${item.host}/`, item.host, currentRuleListCache);
    const exactRule = findExactAutoSwitchRule(config, 'domain', item.host);
    return {
      host: item.host,
      count: item.count,
      failed: item.failed,
      verdict: route.verdict,
      profileId: route.profileId,
      profileName: route.profileName,
      layer: route.layer,
      matchedRule: route.matchedRule,
      exactRule,
    };
  });

  const [syncStatus, proxyControlLevel] = await Promise.all([
    getSyncStatusSummary(config),
    getProxyControlLevel(),
  ]);

  const ruleListInfo = summarizeRuleListCache(currentRuleListCache, config);

  scheduleBadgeRefresh(40);

  return {
    tab: tab
      ? {
          id: tab.id,
          url,
          title: tab.title || '',
          favIconUrl: tab.favIconUrl || '',
          inspectable,
          host,
          failedHosts,
          mainError,
        }
      : null,
    site,
    subHosts,
    config,
    syncStatus,
    ruleListInfo,
    proxyControlLevel,
    lastProxyError,
  };
}

async function commitConfig(nextConfig) {
  const res = await saveConfig(nextConfig);
  currentConfig = res.config;
  await applyProxySettings(currentConfig, currentRuleListCache);
  scheduleBadgeRefresh(40);
  notifyUiConfigUpdated();
  return res;
}

const RULE_LIST_FETCH_TIMEOUT_MS = 20000;

async function fetchAndCacheRuleList(url, format = 'autoproxy') {
  const cleanUrl = String(url || '').trim();
  if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) {
    throw new Error('Invalid rule list URL (must start with http:// or https://)');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RULE_LIST_FETCH_TIMEOUT_MS);
  let resp;
  try {
    resp = await fetch(cleanUrl, {
      cache: 'no-cache',
      signal: controller.signal,
    });
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error('Request timed out (20s) while downloading rule list');
    }
    throw new Error(`Network error while downloading rule list: ${error?.message || error}`);
  } finally {
    clearTimeout(timer);
  }
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} while downloading rule list`);
  }
  const text = await resp.text();
  const parsed = parseRuleList(text, format);
  const totalCount = parsed.domains.length + parsed.wildcards.length;
  if (totalCount === 0) {
    throw new Error('No valid rules found in downloaded list (check URL or format)');
  }
  const cacheObj = {
    url: cleanUrl,
    format,
    fetchedAt: Date.now(),
    ...parsed,
  };
  currentRuleListCache = cacheObj;
  await setRuleListCache(cacheObj);
  return cacheObj;
}

async function openOptionsPage(hash = '') {
  const baseUrl = chrome.runtime.getURL('options.html');
  const fullUrl = hash ? `${baseUrl}#${hash.replace(/^#/, '')}` : baseUrl;
  const existingTabs = await chrome.tabs.query({ url: `${baseUrl}*` });
  if (existingTabs.length > 0 && existingTabs[0].id) {
    await chrome.tabs.update(existingTabs[0].id, { active: true, url: fullUrl });
    if (typeof existingTabs[0].windowId === 'number') {
      await chrome.windows.update(existingTabs[0].windowId, { focused: true }).catch(() => {});
    }
    return;
  }
  await chrome.tabs.create({ url: fullUrl });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    if (message?.type === 'overlay_closed') {
      if (sender?.id !== chrome.runtime.id) {
        throw new Error('Unauthorized sender');
      }
      revokeOverlayToken(message.payload?.token, sender.tab?.id ?? null);
      return { closed: true };
    }

    const senderCheck = parseOverlaySender(sender);
    if (!senderCheck.valid) {
      throw new Error('Unauthorized overlay session');
    }

    const payloadTabId = Number.isInteger(message?.payload?.tabId) ? message.payload.tabId : null;
    const requestedTabId = senderCheck.isOverlay
      ? sender.tab?.id ?? null
      : payloadTabId ?? sender.tab?.id ?? null;

    switch (message?.type) {
      case 'get_state': {
        return await buildInspectState(requestedTabId);
      }
      case 'set_active_profile': {
        const config = await ensureInitialized();
        const profileId = String(message.payload?.profileId || '').trim();
        const next = normalizeConfig({ ...config, activeProfileId: profileId });
        const saved = await commitConfig(next);
        return {
          config: saved.config,
          syncStatus: await getSyncStatusSummary(saved.config),
          syncOk: saved.syncOk,
          syncError: saved.syncError,
        };
      }
      case 'set_site_rule': {
        const config = await ensureInitialized();
        const { matchType, pattern, profileId, switchToAuto = true } = message.payload || {};
        let next = upsertAutoSwitchRule(config, { matchType, pattern, profileId });
        const switchedToAuto = Boolean(
          switchToAuto && next.activeProfileId !== BUILTIN_PROFILE_IDS.AUTO_SWITCH
        );
        if (switchedToAuto) {
          next = { ...next, activeProfileId: BUILTIN_PROFILE_IDS.AUTO_SWITCH };
        }
        const saved = await commitConfig(next);
        return {
          config: saved.config,
          switchedToAuto,
          syncStatus: await getSyncStatusSummary(saved.config),
        };
      }
      case 'remove_site_rule': {
        const config = await ensureInitialized();
        const ruleId = String(message.payload?.ruleId || '').trim();
        const next = removeAutoSwitchRuleById(config, ruleId);
        const saved = await commitConfig(next);
        return {
          config: saved.config,
          syncStatus: await getSyncStatusSummary(saved.config),
        };
      }
      case 'save_config': {
        const next = normalizeConfig(message.payload?.config);
        const saved = await commitConfig(next);
        return {
          config: saved.config,
          syncStatus: await getSyncStatusSummary(saved.config),
          syncOk: saved.syncOk,
          syncError: saved.syncError,
        };
      }
      case 'set_prefs': {
        const config = await ensureInitialized();
        const next = normalizeConfig({
          ...config,
          prefs: { ...config.prefs, ...(message.payload || {}) },
        });
        const saved = await commitConfig(next);
        return {
          config: saved.config,
          prefs: saved.config.prefs,
          syncStatus: await getSyncStatusSummary(saved.config),
        };
      }
      case 'set_sync_enabled': {
        const config = await ensureInitialized();
        const enabled = Boolean(message.payload?.enabled);
        await setSyncState({ enabled, lastError: '' });
        if (enabled) {
          await writeConfigToSync(config);
        }
        const syncStatus = await getSyncStatusSummary(config);
        notifyUiConfigUpdated();
        return { syncStatus };
      }
      case 'sync_push': {
        const config = await ensureInitialized();
        const res = await writeConfigToSync(config);
        if (!res.ok) {
          throw new Error(res.error || 'Sync push failed');
        }
        notifyUiConfigUpdated();
        return { syncStatus: await getSyncStatusSummary(config) };
      }
      case 'sync_pull': {
        const res = await pullConfigFromSync();
        if (!res.ok) {
          throw new Error(res.error || 'No synced config found');
        }
        currentConfig = res.config;
        await applyProxySettings(currentConfig, currentRuleListCache);
        scheduleBadgeRefresh(40);
        notifyUiConfigUpdated();
        return {
          config: currentConfig,
          syncStatus: await getSyncStatusSummary(currentConfig),
        };
      }
      case 'update_rule_list': {
        const config = await ensureInitialized();
        const url = String(message.payload?.url ?? config.autoSwitch.ruleList.url ?? '').trim();
        const format = message.payload?.format ?? config.autoSwitch.ruleList.format;
        const profileId = message.payload?.profileId ?? config.autoSwitch.ruleList.profileId;
        const enableOnSuccess = message.payload?.enableOnSuccess !== false;
        const cache = await fetchAndCacheRuleList(url, format);
        const next = normalizeConfig({
          ...config,
          autoSwitch: {
            ...config.autoSwitch,
            ruleList: {
              ...config.autoSwitch.ruleList,
              enabled: enableOnSuccess ? true : config.autoSwitch.ruleList.enabled,
              url: cache.url,
              format: cache.format,
              profileId,
              lastUpdated: cache.fetchedAt,
            },
          },
        });
        const saved = await commitConfig(next);
        return {
          count: cache.domains.length + cache.wildcards.length,
          fetchedAt: cache.fetchedAt,
          config: saved.config,
          syncStatus: await getSyncStatusSummary(saved.config),
          ruleListInfo: summarizeRuleListCache(cache, saved.config),
        };
      }
      case 'reset_defaults': {
        const defaults = createDefaultConfig();
        currentRuleListCache = null;
        await setRuleListCache(null);
        const saved = await commitConfig(defaults);
        return {
          config: saved.config,
          syncStatus: await getSyncStatusSummary(saved.config),
        };
      }
      case 'open_options': {
        await openOptionsPage(message.payload?.hash || '');
        if (senderCheck.isOverlay && typeof sender.tab?.id === 'number') {
          await chrome.tabs.sendMessage(sender.tab.id, { type: 'ps_overlay_close' }).catch(() => {});
          revokeOverlayTokensForTab(sender.tab.id);
        }
        return { opened: true };
      }
      case 'reload_active_tab': {
        const tab = await resolveTargetTab(requestedTabId);
        if (tab?.id && isInspectableUrl(tab.url)) {
          tabMainErrors.delete(tab.id);
          tabOverlayFallbackUrls.delete(tab.id);
          revokeOverlayTokensForTab(tab.id);
          await syncTabActionPopup(tab.id, tab.url);
          await chrome.tabs.reload(tab.id);
        }
        return { reloaded: true };
      }
      default:
        throw new Error(`Unknown message type: ${message?.type}`);
    }
  })()
    .then((data) => sendResponse({ ok: true, data }))
    .catch((error) =>
      sendResponse({
        ok: false,
        error: error?.message || String(error),
      })
    );
  return true;
});

// Initialize proxy settings as soon as the service worker wakes up.
ensureInitialized();
