import { createDefaultConfig, generateId, normalizeConfig } from './proxy.js';

export const SYNC_QUOTA_BYTES = 102400;
export const SYNC_ITEM_QUOTA_BYTES = 8192;
export const SAFE_CHUNK_BYTE_BUDGET = 7000;

export const LOCAL_CONFIG_KEY = 'ps_config';
export const LOCAL_SYNC_META_KEY = 'ps_sync_state';
export const LOCAL_RULE_LIST_CACHE_KEY = 'ps_rule_list_cache';

export const SYNC_META_KEY = 'ps_sync_meta';
export const SYNC_CHUNK_PREFIX = 'ps_sync_';

const encoder = new TextEncoder();

export function utf8ByteLength(str) {
  return encoder.encode(String(str ?? '')).length;
}

/**
 * Splits a string into chunks where each serialized JSON item + key name stays
 * strictly under Chrome's 8,192-byte QUOTA_BYTES_PER_ITEM limit, even with
 * multi-byte UTF-8 characters and JSON escaping.
 */
export function splitIntoSyncChunks(serializedJson, maxItemBytes = SAFE_CHUNK_BYTE_BUDGET) {
  const str = String(serializedJson ?? '');
  if (!str) return [''];
  const chunks = [];
  let start = 0;
  const n = str.length;

  while (start < n) {
    // Start with a conservative slice estimate and adjust to stay under maxItemBytes.
    let end = Math.min(n, start + Math.max(1, Math.floor(maxItemBytes / 2)));
    // Grow greedily while comfortably under budget.
    while (end < n) {
      const nextEnd = Math.min(n, end + 512);
      const candidate = str.slice(start, nextEnd);
      if (utf8ByteLength(JSON.stringify(candidate)) <= maxItemBytes) {
        end = nextEnd;
      } else {
        break;
      }
    }
    // Fine-tune if still slightly over budget (e.g., dense 3-4 byte UTF-8 or escaped quotes).
    while (end > start + 1 && utf8ByteLength(JSON.stringify(str.slice(start, end))) > maxItemBytes) {
      end -= Math.max(1, Math.floor((end - start) / 4));
    }
    // Never split a UTF-16 surrogate pair across chunk boundaries.
    if (end < n) {
      const prevCode = str.charCodeAt(end - 1);
      if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
        end -= 1;
      }
    }
    if (end <= start) {
      end = Math.min(n, start + 1);
    }
    chunks.push(str.slice(start, end));
    start = end;
  }

  return chunks;
}

export function prepareConfigForSync(config) {
  const normalized = normalizeConfig(config);
  const stripCreds = normalized.prefs?.syncCredentials === false;
  if (!stripCreds) return normalized;
  return {
    ...normalized,
    profiles: normalized.profiles.map((p) =>
      p.kind === 'fixed' ? { ...p, username: '', password: '' } : p
    ),
  };
}

export function mergeLocalCredentials(remoteConfig, localConfig) {
  const remote = normalizeConfig(remoteConfig);
  if (remote.prefs?.syncCredentials !== false || !localConfig) {
    return remote;
  }
  const localById = new Map(
    (localConfig.profiles || []).filter((p) => p.kind === 'fixed').map((p) => [p.id, p])
  );
  return {
    ...remote,
    profiles: remote.profiles.map((p) => {
      if (p.kind !== 'fixed') return p;
      const local = localById.get(p.id);
      if (!local) return p;
      return {
        ...p,
        username: p.username || local.username || '',
        password: p.password || local.password || '',
      };
    }),
  };
}

export function estimateSyncPayload(config) {
  const syncable = prepareConfigForSync(config);
  const serialized = JSON.stringify(syncable);
  const chunks = splitIntoSyncChunks(serialized);
  let totalBytes = utf8ByteLength(SYNC_META_KEY) + utf8ByteLength(JSON.stringify({
    v: 1,
    rev: Date.now(),
    updatedAt: Date.now(),
    chunks: chunks.length,
    clientId: 'client_00000000',
  }));
  for (let i = 0; i < chunks.length; i += 1) {
    const key = `${SYNC_CHUNK_PREFIX}${i}`;
    totalBytes += utf8ByteLength(key) + utf8ByteLength(JSON.stringify(chunks[i]));
  }
  return {
    serialized,
    chunks,
    totalBytes,
    quotaBytes: SYNC_QUOTA_BYTES,
    exceedsQuota: totalBytes > SYNC_QUOTA_BYTES - 2048,
  };
}

function getDefaultSyncState() {
  return {
    enabled: true,
    clientId: generateId('dev'),
    lastSyncedAt: 0,
    lastSyncedRev: 0,
    lastError: '',
  };
}

function resolveStorageAreas(storageOverride) {
  if (storageOverride) return storageOverride;
  return {
    local: chrome.storage.local,
    sync: chrome.storage.sync || null,
  };
}

export async function getSyncState(storageOverride = null) {
  const { local } = resolveStorageAreas(storageOverride);
  try {
    const stored = await local.get(LOCAL_SYNC_META_KEY);
    const existing = stored?.[LOCAL_SYNC_META_KEY];
    if (existing && typeof existing === 'object' && existing.clientId) {
      return { ...getDefaultSyncState(), ...existing };
    }
    const fresh = getDefaultSyncState();
    await local.set({ [LOCAL_SYNC_META_KEY]: fresh }).catch(() => {});
    return fresh;
  } catch {
    return getDefaultSyncState();
  }
}

export async function setSyncState(patch, storageOverride = null) {
  const { local } = resolveStorageAreas(storageOverride);
  const next = { ...(await getSyncState(storageOverride)), ...(patch || {}) };
  try {
    await local.set({ [LOCAL_SYNC_META_KEY]: next });
  } catch {
    // Ignore local storage errors in restricted contexts.
  }
  return next;
}

export async function readConfigFromSync(storageOverride = null) {
  const { sync } = resolveStorageAreas(storageOverride);
  if (!sync) return null;
  try {
    const metaResult = await sync.get(SYNC_META_KEY);
    const meta = metaResult?.[SYNC_META_KEY];
    if (!meta || typeof meta !== 'object' || !Number.isInteger(meta.chunks) || meta.chunks <= 0) {
      return null;
    }
    const keys = [];
    for (let i = 0; i < meta.chunks; i += 1) {
      keys.push(`${SYNC_CHUNK_PREFIX}${i}`);
    }
    const chunkMap = await sync.get(keys);
    let joined = '';
    for (const key of keys) {
      if (typeof chunkMap?.[key] !== 'string') {
        return null; // Incomplete chunk set (e.g., mid-write); wait for complete sync.
      }
      joined += chunkMap[key];
    }
    const parsed = JSON.parse(joined);
    return {
      meta,
      config: normalizeConfig(parsed),
    };
  } catch {
    return null;
  }
}

export async function writeConfigToSync(config, storageOverride = null) {
  const { sync } = resolveStorageAreas(storageOverride);
  const syncState = await getSyncState(storageOverride);
  if (!sync) {
    const updated = await setSyncState(
      { lastError: 'chrome.storage.sync unavailable' },
      storageOverride
    );
    return { ok: false, error: updated.lastError, syncState: updated };
  }

  const estimate = estimateSyncPayload(config);
  if (estimate.exceedsQuota) {
    const err = 'Config exceeds Chrome Sync 100 KB quota';
    const updated = await setSyncState({ lastError: err }, storageOverride);
    return { ok: false, error: err, syncState: updated, estimate };
  }

  try {
    const prevMetaRes = await sync.get(SYNC_META_KEY);
    const prevChunkCount = Number.isInteger(prevMetaRes?.[SYNC_META_KEY]?.chunks)
      ? prevMetaRes[SYNC_META_KEY].chunks
      : 0;

    const now = Date.now();
    const nextRev = Math.max(now, (syncState.lastSyncedRev || 0) + 1);
    const meta = {
      v: 1,
      rev: nextRev,
      updatedAt: now,
      chunks: estimate.chunks.length,
      clientId: syncState.clientId,
    };

    const payload = { [SYNC_META_KEY]: meta };
    for (let i = 0; i < estimate.chunks.length; i += 1) {
      payload[`${SYNC_CHUNK_PREFIX}${i}`] = estimate.chunks[i];
    }

    await sync.set(payload);

    if (prevChunkCount > estimate.chunks.length) {
      const staleKeys = [];
      for (let i = estimate.chunks.length; i < prevChunkCount; i += 1) {
        staleKeys.push(`${SYNC_CHUNK_PREFIX}${i}`);
      }
      await sync.remove(staleKeys);
    }

    const updated = await setSyncState(
      {
        lastSyncedAt: now,
        lastSyncedRev: nextRev,
        lastError: '',
      },
      storageOverride
    );
    return { ok: true, meta, estimate, syncState: updated };
  } catch (error) {
    const errMsg = error?.message || String(error);
    const updated = await setSyncState({ lastError: errMsg }, storageOverride);
    return { ok: false, error: errMsg, syncState: updated, estimate };
  }
}

export async function loadConfig(storageOverride = null) {
  const { local } = resolveStorageAreas(storageOverride);
  const syncState = await getSyncState(storageOverride);

  let localConfig = null;
  try {
    const localRes = await local.get(LOCAL_CONFIG_KEY);
    if (localRes?.[LOCAL_CONFIG_KEY]) {
      localConfig = normalizeConfig(localRes[LOCAL_CONFIG_KEY]);
    }
  } catch {
    localConfig = null;
  }

  if (syncState.enabled) {
    const remote = await readConfigFromSync(storageOverride);
    if (remote?.config) {
      const merged = mergeLocalCredentials(remote.config, localConfig);
      if (!localConfig || (remote.meta.rev || 0) > (syncState.lastSyncedRev || 0)) {
        await local.set({ [LOCAL_CONFIG_KEY]: merged }).catch(() => {});
        const updatedSync = await setSyncState(
          {
            lastSyncedAt: remote.meta.updatedAt || Date.now(),
            lastSyncedRev: remote.meta.rev || Date.now(),
            lastError: '',
          },
          storageOverride
        );
        return { config: merged, syncState: updatedSync, source: 'sync' };
      }
      return { config: localConfig, syncState, source: 'local' };
    }
  }

  if (localConfig) {
    return { config: localConfig, syncState, source: 'local' };
  }

  const defaults = createDefaultConfig();
  await local.set({ [LOCAL_CONFIG_KEY]: defaults }).catch(() => {});
  if (syncState.enabled) {
    const pushRes = await writeConfigToSync(defaults, storageOverride);
    return { config: defaults, syncState: pushRes.syncState, source: 'default' };
  }
  return { config: defaults, syncState, source: 'default' };
}

export async function saveConfig(nextConfig, storageOverride = null) {
  const { local } = resolveStorageAreas(storageOverride);
  const normalized = normalizeConfig(nextConfig);
  await local.set({ [LOCAL_CONFIG_KEY]: normalized });
  const syncState = await getSyncState(storageOverride);

  if (syncState.enabled) {
    const pushRes = await writeConfigToSync(normalized, storageOverride);
    return {
      config: normalized,
      syncState: pushRes.syncState,
      syncOk: pushRes.ok,
      syncError: pushRes.error || '',
    };
  }
  return { config: normalized, syncState, syncOk: true, syncError: '' };
}

export async function pullConfigFromSync(storageOverride = null) {
  const { local } = resolveStorageAreas(storageOverride);
  const localRes = await local.get(LOCAL_CONFIG_KEY).catch(() => ({}));
  const localConfig = localRes?.[LOCAL_CONFIG_KEY]
    ? normalizeConfig(localRes[LOCAL_CONFIG_KEY])
    : null;
  const remote = await readConfigFromSync(storageOverride);
  if (!remote?.config) {
    return { ok: false, error: 'No synced config found in Chrome Sync' };
  }
  const merged = mergeLocalCredentials(remote.config, localConfig);
  await local.set({ [LOCAL_CONFIG_KEY]: merged });
  const syncState = await setSyncState(
    {
      lastSyncedAt: remote.meta.updatedAt || Date.now(),
      lastSyncedRev: remote.meta.rev || Date.now(),
      lastError: '',
    },
    storageOverride
  );
  return { ok: true, config: merged, syncState };
}

export async function getSyncStatusSummary(config, storageOverride = null) {
  const syncState = await getSyncState(storageOverride);
  const estimate = estimateSyncPayload(config || createDefaultConfig());
  return {
    enabled: Boolean(syncState.enabled),
    lastSyncedAt: syncState.lastSyncedAt || 0,
    lastSyncedRev: syncState.lastSyncedRev || 0,
    lastError: syncState.lastError || '',
    bytesUsed: estimate.totalBytes,
    quotaBytes: estimate.quotaBytes,
    chunks: estimate.chunks.length,
    exceedsQuota: estimate.exceedsQuota,
  };
}

export async function getRuleListCache(storageOverride = null) {
  const { local } = resolveStorageAreas(storageOverride);
  try {
    const res = await local.get(LOCAL_RULE_LIST_CACHE_KEY);
    return res?.[LOCAL_RULE_LIST_CACHE_KEY] || null;
  } catch {
    return null;
  }
}

export async function setRuleListCache(cacheObj, storageOverride = null) {
  const { local } = resolveStorageAreas(storageOverride);
  try {
    if (!cacheObj) {
      await local.remove(LOCAL_RULE_LIST_CACHE_KEY);
    } else {
      await local.set({ [LOCAL_RULE_LIST_CACHE_KEY]: cacheObj });
    }
  } catch {
    // Ignore local cache write errors.
  }
}
