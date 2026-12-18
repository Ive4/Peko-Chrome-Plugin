import { drawToolbarIcon } from '../shared/brand.js';
import {
  NATIVE_HOST_NAME,
  classifyNativeError,
  extractHostFromUrl,
  formatLayerLabel,
  formatScopeLabel,
  isInspectableUrl,
  normalizeRuleScope,
  resolveActionMode,
} from '../shared/domain.js';

const MAX_HOSTS_PER_TAB = 100;
const NATIVE_IDLE_DISCONNECT_MS = 2500;
const OVERLAY_TOKEN_TTL_MS = 30 * 60 * 1000;
const NATIVE_POPUP_PATH = 'popup.html';
const DEFAULT_PREFS = {
  autoReloadOnRuleChange: true,
  themeOverride: 'sync', // 'sync' | 'light' | 'dark'
  languageOverride: 'sync', // 'sync' | 'zh-CN' | 'en'
};

/** @type {Map<number, Map<string, { count: number, failed: boolean, lastSeen: number }>>} */
const tabHosts = new Map();
/** @type {Map<number, { host: string, error: string, timestamp: number }>} */
const tabMainErrors = new Map();
/** @type {Map<string, { tabId: number, createdAt: number }>} */
const overlayTokens = new Map();
/** @type {Map<number, string>} */
const tabOverlayFallbackUrls = new Map();

let nativePort = null;
let nextRequestId = 1;
/** @type {Map<number, { resolve: Function, reject: Function, timer: any }>} */
const pendingRequests = new Map();
let badgeUpdateTimer = null;
let idleDisconnectTimer = null;

function clearIdleDisconnect() {
  if (idleDisconnectTimer !== null) {
    clearTimeout(idleDisconnectTimer);
    idleDisconnectTimer = null;
  }
}

function scheduleIdleDisconnect() {
  clearIdleDisconnect();
  if (!nativePort || pendingRequests.size > 0) return;
  idleDisconnectTimer = setTimeout(() => {
    idleDisconnectTimer = null;
    if (nativePort && pendingRequests.size === 0) {
      const port = nativePort;
      nativePort = null;
      try {
        port.disconnect();
      } catch {
        // Ignore errors if browser already closed the port.
      }
    }
  }, NATIVE_IDLE_DISCONNECT_MS);
}

function ensurePort() {
  if (nativePort) return nativePort;
  const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  port.onMessage.addListener((message) => {
    const id = message?.id;
    const entry = pendingRequests.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pendingRequests.delete(id);
    if (message.ok) {
      entry.resolve(message.data);
    } else {
      const err = new Error(message.error || 'Native host command failed');
      err.code = message.code || classifyNativeError(err.message);
      entry.reject(err);
    }
    scheduleIdleDisconnect();
  });
  port.onDisconnect.addListener(() => {
    clearIdleDisconnect();
    const lastError = chrome.runtime.lastError?.message || 'Native messaging host disconnected';
    const code = classifyNativeError(lastError);
    nativePort = null;
    for (const [id, entry] of pendingRequests.entries()) {
      clearTimeout(entry.timer);
      pendingRequests.delete(id);
      const err = new Error(lastError);
      err.code = code;
      entry.reject(err);
    }
  });
  nativePort = port;
  return port;
}

function callNative(action, payload = {}, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    clearIdleDisconnect();
    let port;
    try {
      port = ensurePort();
    } catch (error) {
      const err = new Error(error?.message || 'Native messaging unavailable');
      err.code = classifyNativeError(err.message);
      reject(err);
      return;
    }

    const id = nextRequestId++;
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      const err = new Error(`Request "${action}" timed out`);
      err.code = 'timeout';
      reject(err);
      scheduleIdleDisconnect();
    }, timeoutMs);

    pendingRequests.set(id, { resolve, reject, timer });
    try {
      port.postMessage({ id, action, payload });
    } catch (error) {
      clearTimeout(timer);
      pendingRequests.delete(id);
      const err = new Error(error?.message || 'Failed to send message to native host');
      err.code = classifyNativeError(err.message);
      nativePort = null;
      reject(err);
    }
  });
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
  for (const host of map.keys()) {
    if (host !== mainHost) {
      hosts.push(host);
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
      const valid = Boolean(entry && typeof sender.tab?.id === 'number' && entry.tabId === sender.tab.id);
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
  if (typeof tabId !== 'number') return 'none';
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
  const ping = await chrome.tabs.sendMessage(tab.id, { type: 'peko_overlay_ping' }).catch(() => null);
  if (ping?.open) {
    await chrome.tabs.sendMessage(tab.id, { type: 'peko_overlay_close' }).catch(() => {});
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
    type: 'peko_overlay_open',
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
    if (mode === 'none') {
      await setTabActionPopup(tab.id, '');
      return;
    }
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

function buildActionImageData(status) {
  if (typeof OffscreenCanvas === 'undefined') return null;
  const imageData = {};
  for (const size of [16, 32]) {
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    drawToolbarIcon(ctx, size, status);
    imageData[size] = ctx.getImageData(0, 0, size, size);
  }
  return imageData;
}

async function setActionIndicator(tabId, status, badgeText, badgeColor, title) {
  try {
    const imageData = buildActionImageData(status);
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

function formatSiteBadgeContext(site) {
  if (!site) return '';
  const layerText = site.rule_layer ? formatLayerLabel(site.rule_layer, 'zh-CN') : '';
  const scopeText =
    site.matched_scope && normalizeRuleScope(site.matched_scope).kind === 'app'
      ? formatScopeLabel(site.matched_scope, 'zh-CN')
      : !layerText && site.matched_scope
        ? formatScopeLabel(site.matched_scope, 'zh-CN')
        : '';
  const detail = [layerText, scopeText].filter(Boolean).join(' · ');
  return detail ? ` [${detail}]` : '';
}

async function refreshActiveTabBadge() {
  const tab = await getActiveTab();
  if (!tab?.id) return;
  const tabId = tab.id;
  const url = tab.url || '';
  const host = extractHostFromUrl(url);
  await syncTabActionPopup(tabId, url);

  try {
    const data = await callNative('inspect', {
      url: isInspectableUrl(url) ? url : null,
      host,
      sub_hosts: host ? getTabSubHosts(tabId, host) : [],
    });

    if (!data?.connected) {
      await setActionIndicator(tabId, 'offline', '!', '#6e6e73', 'Peko 未运行');
      return;
    }
    const peko = data.peko;
    if (!peko?.running) {
      await setActionIndicator(tabId, 'stopped', '!', '#6e6e73', 'Peko 核心已停止');
      return;
    }
    if (peko.protected) {
      await setActionIndicator(tabId, 'guard', 'G', '#0066cc', 'Peko · Claude 保护中');
      return;
    }
    if (!data.site) {
      const sel = peko.proxy_selection || {};
      const takeover = sel.tun ? 'TUN' : sel.system_proxy ? '系统代理' : sel.pac ? 'PAC' : '本地端口';
      await setActionIndicator(tabId, 'proxy', '', '#0066cc', `Peko · ${takeover}`);
      return;
    }

    const site = data.site;
    const outbound = site.effective_outbound || site.effective_policy || '';
    const mainError = tabMainErrors.get(tabId);
    const failedHosts = getTabFailedHosts(tabId);
    const mainFailed = Boolean(
      (mainError && mainError.host === site.host) || failedHosts.includes(site.host)
    );

    if (mainFailed) {
      await setActionIndicator(
        tabId,
        'failed',
        '!',
        '#d97706',
        `${site.host} 无法访问 · 点击切换代理或直连`
      );
      return;
    }

    const contextSuffix = formatSiteBadgeContext(site);

    if (site.verdict === 'direct') {
      await setActionIndicator(
        tabId,
        'direct',
        'D',
        '#167940',
        `${site.host} · 直连${contextSuffix}`
      );
    } else if (site.verdict === 'reject') {
      await setActionIndicator(
        tabId,
        'reject',
        '×',
        '#c82626',
        `${site.host} · 已拦截${contextSuffix}`
      );
    } else if (site.verdict === 'proxy') {
      await setActionIndicator(
        tabId,
        'proxy',
        'P',
        '#0066cc',
        `${site.host} · 代理${outbound ? ` (${outbound})` : ''}${contextSuffix}`
      );
    } else {
      await setActionIndicator(tabId, 'unknown', '?', '#9e4f06', `${site.host}${contextSuffix}`);
    }
  } catch (error) {
    if (error?.code === 'host_not_found') {
      await setActionIndicator(tabId, 'offline', '!', '#6e6e73', 'Peko 尚未注册本地桥接');
    } else {
      await setActionIndicator(tabId, 'offline', '!', '#6e6e73', 'Peko 未连接');
    }
  }
}

function scheduleBadgeRefresh(delayMs = 200) {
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
  scheduleBadgeRefresh(80);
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
    scheduleBadgeRefresh(180);
  }
});

if (chrome.runtime?.onInstalled) {
  chrome.runtime.onInstalled.addListener(() => {
    syncActiveTabsPopup();
  });
}

if (chrome.runtime?.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    syncActiveTabsPopup();
  });
}

async function getPrefs() {
  try {
    const stored = await chrome.storage.local.get('peko_prefs');
    return { ...DEFAULT_PREFS, ...(stored.peko_prefs || {}) };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

async function setPrefs(patch) {
  const next = { ...(await getPrefs()), ...(patch || {}) };
  try {
    await chrome.storage.local.set({ peko_prefs: next });
  } catch {
    // Ignore storage quota errors in mock contexts.
  }
  return next;
}

async function resolveTargetTab(requestedTabId = null) {
  if (Number.isInteger(requestedTabId)) {
    const specific = await chrome.tabs.get(requestedTabId).catch(() => null);
    if (specific) return specific;
  }
  return await getActiveTab();
}

async function handleInspectForActiveTab(requestedTabId = null) {
  const tab = await resolveTargetTab(requestedTabId);
  const url = tab?.url || '';
  const inspectable = isInspectableUrl(url);
  const host = inspectable ? extractHostFromUrl(url) : null;
  const subHosts = tab?.id && host ? getTabSubHosts(tab.id, host) : [];
  const failedHosts = tab?.id ? getTabFailedHosts(tab.id) : [];
  const mainError = tab?.id ? tabMainErrors.get(tab.id) || null : null;

  const data = await callNative('inspect', {
    url: inspectable ? url : null,
    host,
    sub_hosts: subHosts,
  });

  scheduleBadgeRefresh(50);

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
    inspect: data,
  };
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
      case 'get_active_inspect': {
        return await handleInspectForActiveTab(requestedTabId);
      }
      case 'get_prefs': {
        return await getPrefs();
      }
      case 'set_prefs': {
        return await setPrefs(message.payload);
      }
      case 'set_site_rule': {
        const res = await callNative('set_site_rule', message.payload);
        scheduleBadgeRefresh(80);
        return res;
      }
      case 'remove_site_rule': {
        const res = await callNative('remove_site_rule', message.payload);
        scheduleBadgeRefresh(80);
        return res;
      }
      case 'close_connections': {
        return await callNative('close_connections', message.payload);
      }
      case 'test_group_delay': {
        return await callNative('test_group_delay', message.payload || {}, 30000);
      }
      case 'start_core': {
        const res = await callNative('start_core', {}, 30000);
        scheduleBadgeRefresh(150);
        return res;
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
        code: error?.code || classifyNativeError(error?.message),
        error: error?.message || String(error),
      })
    );
  return true;
});
