import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_EXTENSION_ID,
  canInjectOverlayUrl,
  extractHostFromUrl,
  extractRootDomain,
  formatBytes,
  isInspectableUrl,
  isIpAddress,
  matchDomainSuffix,
  matchIpv4Cidr,
  resolveActionMode,
} from '../shared/domain.js';
import {
  BUILTIN_PROFILE_IDS,
  buildChromeProxyConfig,
  createDefaultConfig,
  evaluateRouting,
  findExactAutoSwitchRule,
  formatProxyEndpoint,
  generateAutoSwitchPac,
  normalizeConfig,
  parseRuleList,
  profileToPacDirective,
  removeAutoSwitchRuleById,
  upsertAutoSwitchRule,
} from '../shared/proxy.js';
import {
  SYNC_CHUNK_PREFIX,
  SYNC_ITEM_QUOTA_BYTES,
  SYNC_META_KEY,
  estimateSyncPayload,
  loadConfig,
  pullConfigFromSync,
  readConfigFromSync,
  saveConfig,
  setSyncState,
  splitIntoSyncChunks,
  utf8ByteLength,
  writeConfigToSync,
} from '../shared/sync_storage.js';
import { MESSAGES, resolveLanguage, t } from '../shared/i18n.js';
import { accentColorHex, drawToolbarIcon, icon } from '../shared/brand.js';
import { buildZipBuffer, collectStoreEntries } from '../scripts/package-store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = path.resolve(__dirname, '..');

function deriveChromeExtensionId(spkiBase64) {
  const der = Buffer.from(spkiBase64, 'base64');
  const hash = crypto.createHash('sha256').update(der).digest();
  let id = '';
  for (let i = 0; i < 16; i += 1) {
    id += String.fromCharCode(97 + ((hash[i] >> 4) & 0xf));
    id += String.fromCharCode(97 + (hash[i] & 0xf));
  }
  return id;
}

function createMemoryArea({ enforceSyncQuotas = false } = {}) {
  const map = new Map();
  return {
    _map: map,
    async get(keys) {
      if (keys == null) return Object.fromEntries(map.entries());
      const list = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys);
      const out = {};
      for (const k of list) {
        if (map.has(k)) out[k] = structuredClone(map.get(k));
      }
      return out;
    },
    async set(items) {
      if (enforceSyncQuotas) {
        const nextMap = new Map(map);
        for (const [k, v] of Object.entries(items)) {
          const size = utf8ByteLength(k) + utf8ByteLength(JSON.stringify(v));
          if (size > SYNC_ITEM_QUOTA_BYTES) {
            throw new Error(`QUOTA_BYTES_PER_ITEM exceeded for key "${k}": ${size} bytes`);
          }
          nextMap.set(k, v);
        }
        let total = 0;
        for (const [k, v] of nextMap.entries()) {
          total += utf8ByteLength(k) + utf8ByteLength(JSON.stringify(v));
        }
        if (total > 102400) {
          throw new Error(`QUOTA_BYTES exceeded: ${total} bytes`);
        }
      }
      for (const [k, v] of Object.entries(items)) {
        map.set(k, structuredClone(v));
      }
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) map.delete(k);
    },
  };
}

test('manifest.json is MV3 standalone SwitchyOmega proxy switcher with Chrome Sync and no nativeMessaging', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.options_page, 'options.html');
  assert.ok(!manifest.permissions.includes('nativeMessaging'), 'nativeMessaging must be removed');
  assert.deepEqual(manifest.permissions.slice().sort(), [
    'proxy',
    'scripting',
    'storage',
    'tabs',
    'webRequest',
    'webRequestAuthProvider',
  ]);
  assert.equal(manifest.action?.default_popup, undefined);
  assert.equal(deriveChromeExtensionId(manifest.key), DEFAULT_EXTENSION_ID);

  for (const size of ['16', '32', '48', '128']) {
    const iconPath = path.join(EXT_ROOT, manifest.icons[size]);
    assert.ok(fs.existsSync(iconPath), `missing icon ${iconPath}`);
  }
});

test('domain helpers extract hosts, root domains, CIDRs, and resolve overlay/popup action modes', () => {
  assert.equal(isInspectableUrl('https://docs.github.com/en'), true);
  assert.equal(isInspectableUrl('chrome://newtab'), false);

  assert.equal(canInjectOverlayUrl('https://github.com/Ive4'), true);
  assert.equal(canInjectOverlayUrl('https://chromewebstore.google.com/detail/foo'), false);

  // Non-web tabs must open native popup so user can switch global proxy mode anywhere.
  assert.equal(resolveActionMode('chrome://newtab'), 'popup');
  assert.equal(resolveActionMode('chrome://extensions'), 'popup');
  assert.equal(resolveActionMode('https://github.com/Ive4'), 'overlay');
  assert.equal(resolveActionMode('https://github.com/Ive4', { hasMainError: true }), 'popup');
  assert.equal(resolveActionMode('https://github.com/Ive4', { injectionFailed: true }), 'popup');

  assert.equal(extractHostFromUrl('https://Docs.GitHub.COM.:443/a'), 'docs.github.com');
  assert.equal(extractHostFromUrl('http://[2001:db8::1]:8443/path'), '2001:db8::1');
  assert.equal(isIpAddress('127.0.0.1'), true);
  assert.equal(isIpAddress('2001:db8::1'), true);
  assert.equal(isIpAddress('github.com'), false);

  assert.equal(extractRootDomain('docs.github.com'), 'github.com');
  assert.equal(extractRootDomain('news.bbc.co.uk'), 'bbc.co.uk');
  assert.equal(extractRootDomain('mail.tsinghua.edu.cn'), 'tsinghua.edu.cn');
  assert.equal(extractRootDomain('192.168.1.10'), '192.168.1.10');
  assert.equal(extractRootDomain('localhost'), 'localhost');

  assert.equal(matchDomainSuffix('gist.github.com', 'github.com'), true);
  assert.equal(matchDomainSuffix('github.com', '*.github.com'), true);
  assert.equal(matchDomainSuffix('notgithub.com', 'github.com'), false);

  assert.equal(matchIpv4Cidr('10.12.34.56', '10.0.0.0/8'), true);
  assert.equal(matchIpv4Cidr('192.168.1.5', '192.168.1.0/24'), true);
  assert.equal(matchIpv4Cidr('192.168.2.5', '192.168.1.0/24'), false);
  assert.equal(formatBytes(2048), '2.0 KiB');
});

test('proxy engine and generated Auto Switch PAC script match with 100% parity in VM', () => {
  let config = createDefaultConfig();
  config.profiles.push({
    id: 'socks_jp',
    name: 'Japan SOCKS5',
    kind: 'fixed',
    scheme: 'socks5',
    host: '127.0.0.1',
    port: 10808,
    username: '',
    password: '',
    bypassList: ['127.0.0.1', 'localhost', '*.corp.local', '10.0.0.0/8'],
    colorIndex: 1,
  });
  config.activeProfileId = BUILTIN_PROFILE_IDS.AUTO_SWITCH;
  config = upsertAutoSwitchRule(config, {
    matchType: 'domain-suffix',
    pattern: 'github.com',
    profileId: 'proxy_default',
  });
  config = upsertAutoSwitchRule(config, {
    matchType: 'domain',
    pattern: 'raw.github.com',
    profileId: 'socks_jp',
  });
  config = upsertAutoSwitchRule(config, {
    matchType: 'wildcard',
    pattern: '*.openai.*',
    profileId: 'socks_jp',
  });
  config = upsertAutoSwitchRule(config, {
    matchType: 'cidr',
    pattern: '172.16.0.0/12',
    profileId: 'proxy_default',
  });
  config = upsertAutoSwitchRule(config, {
    matchType: 'domain',
    pattern: 'ads.example.com',
    profileId: BUILTIN_PROFILE_IDS.REJECT,
  });
  config = upsertAutoSwitchRule(config, {
    matchType: 'domain-suffix',
    pattern: 'corp.local',
    profileId: 'socks_jp',
  });
  config.autoSwitch.ruleList = {
    enabled: true,
    url: 'https://example.com/gfw.txt',
    format: 'autoproxy',
    profileId: 'proxy_default',
    lastUpdated: Date.now(),
  };

  const rawAutoProxy = [
    '[AutoProxy 0.2.9]',
    '! 中文注释测试',
    '||wikipedia.org',
    '||youtube.com:443/watch',
    '||vimeo.com^',
    '@@||zh.wikipedia.org',
    '.twitter.com',
    '|https://discord.com/app',
    '*.reddit.com',
    '*://*.cdn.example.net/video/*',
  ].join('\n');
  // Simulate official 64-char line-wrapped Base64 GFWList!
  const wrappedB64 = Buffer.from(rawAutoProxy, 'utf8')
    .toString('base64')
    .replace(/(.{64})/g, '$1\n');
  const ruleListCache = parseRuleList(wrappedB64, 'autoproxy');
  assert.deepEqual(ruleListCache.domains.sort(), [
    'discord.com',
    'reddit.com',
    'twitter.com',
    'vimeo.com',
    'wikipedia.org',
    'youtube.com',
  ]);
  assert.deepEqual(ruleListCache.exceptions, ['zh.wikipedia.org']);
  assert.deepEqual(ruleListCache.wildcards, ['*://*.cdn.example.net/video/*']);

  // Also test SwitchyOmega Conditions, Clash YAML, and HTML error rejection
  const switchyParsed = parseRuleList(
    '[SwitchyOmega Conditions]\n@with result\n*.google.com +proxy\nHostWildcard: *.openai.com +proxy\n*.baidu.com +direct\n',
    'autoproxy'
  );
  assert.deepEqual(switchyParsed.domains.sort(), ['google.com', 'openai.com']);
  assert.deepEqual(switchyParsed.exceptions, ['baidu.com']);

  const clashParsed = parseRuleList(
    "payload:\n  - '+.claude.ai'\n  - 'DOMAIN-SUFFIX,anthropic.com'\n  - 'DOMAIN,api.github.com'\n",
    'autoproxy'
  );
  assert.deepEqual(clashParsed.domains.sort(), ['anthropic.com', 'api.github.com', 'claude.ai']);

  const htmlErrorParsed = parseRuleList('<!DOCTYPE html><html><body>404 Not Found</body></html>', 'autoproxy');
  assert.equal(htmlErrorParsed.domains.length, 0);
  assert.equal(htmlErrorParsed.wildcards.length, 0);

  const pacSource = generateAutoSwitchPac(config, ruleListCache);
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(pacSource, sandbox);
  const FindProxyForURL = sandbox.FindProxyForURL;
  assert.equal(typeof FindProxyForURL, 'function');

  const cases = [
    ['https://docs.github.com/en', 'docs.github.com', 'PROXY 127.0.0.1:7890', 'proxy', 'custom_rule'],
    ['https://raw.github.com/a/b', 'raw.github.com', 'SOCKS5 127.0.0.1:10808', 'proxy', 'custom_rule'],
    ['https://api.openai.com/v1', 'api.openai.com', 'SOCKS5 127.0.0.1:10808', 'proxy', 'custom_rule'],
    ['http://172.16.5.2/status', '172.16.5.2', 'PROXY 127.0.0.1:7890', 'proxy', 'custom_rule'],
    ['https://ads.example.com/px', 'ads.example.com', 'PROXY 127.0.0.1:0', 'reject', 'custom_rule'],
    ['https://intranet.corp.local/', 'intranet.corp.local', 'DIRECT', 'direct', 'bypass'],
    ['https://en.wikipedia.org/wiki', 'en.wikipedia.org', 'PROXY 127.0.0.1:7890', 'proxy', 'rule_list'],
    ['https://media.cdn.example.net/video/123', 'media.cdn.example.net', 'PROXY 127.0.0.1:7890', 'proxy', 'rule_list'],
    ['https://media.cdn.example.net/image/123', 'media.cdn.example.net', 'DIRECT', 'direct', 'auto_default'],
    ['https://zh.wikipedia.org/wiki', 'zh.wikipedia.org', 'DIRECT', 'direct', 'auto_default'],
    ['https://example.org/', 'example.org', 'DIRECT', 'direct', 'auto_default'],
  ];

  for (const [url, host, expectedPac, expectedVerdict, expectedLayer] of cases) {
    assert.equal(FindProxyForURL(url, host), expectedPac, `PAC mismatch for ${host}`);
    const route = evaluateRouting(config, url, host, ruleListCache);
    assert.equal(route.verdict, expectedVerdict, `verdict mismatch for ${host}`);
    assert.equal(route.layer, expectedLayer, `layer mismatch for ${host}`);
  }

  // Verify buildChromeProxyConfig for all modes
  assert.deepEqual(
    buildChromeProxyConfig({ ...config, activeProfileId: BUILTIN_PROFILE_IDS.DIRECT }),
    { mode: 'direct' }
  );
  assert.deepEqual(
    buildChromeProxyConfig({ ...config, activeProfileId: BUILTIN_PROFILE_IDS.SYSTEM }),
    { mode: 'system' }
  );
  const fixedCfg = buildChromeProxyConfig({ ...config, activeProfileId: 'socks_jp' });
  assert.equal(fixedCfg.mode, 'fixed_servers');
  assert.equal(fixedCfg.rules.singleProxy.scheme, 'socks5');
  assert.equal(fixedCfg.rules.singleProxy.port, 10808);
  assert.equal(profileToPacDirective(config.profiles[1], config), 'SOCKS5 127.0.0.1:10808');
  assert.equal(formatProxyEndpoint(config.profiles[1]), '127.0.0.1:10808');

  // Verify exact rule lookup & removal
  const rule = findExactAutoSwitchRule(config, 'domain-suffix', 'github.com');
  assert.ok(rule);
  const removed = removeAutoSwitchRuleById(config, rule.id);
  assert.equal(findExactAutoSwitchRule(removed, 'domain-suffix', 'github.com'), null);
});

test('chunked Chrome Sync storage respects 8KB per-item quota, cleans stale chunks, and preserves local credentials', async () => {
  const storage = {
    local: createMemoryArea({ enforceSyncQuotas: false }),
    sync: createMemoryArea({ enforceSyncQuotas: true }),
  };

  // Multi-byte UTF-8 + escaped quotes stress test
  let cfg = createDefaultConfig();
  cfg.profiles[0].name = '香港高速节点 "HK-01" 🚀';
  cfg.profiles[0].username = 'alice';
  cfg.profiles[0].password = 's3cr3t!';
  for (let i = 0; i < 260; i += 1) {
    cfg.autoSwitch.rules.push({
      id: `rule_${i}`,
      enabled: true,
      matchType: 'domain-suffix',
      pattern: `service-${i}.sub-domain.example-site-${i}.com`,
      profileId: 'proxy_default',
    });
  }

  const estimate = estimateSyncPayload(cfg);
  assert.ok(estimate.chunks.length >= 2, 'large config must split into multiple sync chunks');
  for (let i = 0; i < estimate.chunks.length; i += 1) {
    const key = `${SYNC_CHUNK_PREFIX}${i}`;
    const itemBytes = utf8ByteLength(key) + utf8ByteLength(JSON.stringify(estimate.chunks[i]));
    assert.ok(itemBytes <= SYNC_ITEM_QUOTA_BYTES, `chunk ${i} exceeded 8KB: ${itemBytes}`);
  }

  // Round-trip save & read
  const saveRes = await saveConfig(cfg, storage);
  assert.equal(saveRes.syncOk, true);
  assert.equal(storage.sync._map.get(SYNC_META_KEY).chunks, estimate.chunks.length);

  const remote = await readConfigFromSync(storage);
  assert.equal(remote.config.autoSwitch.rules.length, 260);
  assert.equal(remote.config.profiles[0].name, '香港高速节点 "HK-01" 🚀');
  assert.equal(remote.config.profiles[0].password, 's3cr3t!');

  // Shrink config -> stale chunks must be removed from chrome.storage.sync
  const prevChunkCount = estimate.chunks.length;
  cfg.autoSwitch.rules = cfg.autoSwitch.rules.slice(0, 3);
  const shrunkRes = await saveConfig(cfg, storage);
  assert.equal(shrunkRes.syncOk, true);
  const newChunkCount = storage.sync._map.get(SYNC_META_KEY).chunks;
  assert.ok(newChunkCount < prevChunkCount);
  for (let i = newChunkCount; i < prevChunkCount; i += 1) {
    assert.equal(storage.sync._map.has(`${SYNC_CHUNK_PREFIX}${i}`), false);
  }

  // Credential redaction when syncCredentials === false
  cfg.prefs.syncCredentials = false;
  await saveConfig(cfg, storage);
  const redactedRemote = await readConfigFromSync(storage);
  assert.equal(redactedRemote.config.profiles[0].username, '');
  assert.equal(redactedRemote.config.profiles[0].password, '');

  // Pulling from sync must keep local credentials intact
  const pulled = await pullConfigFromSync(storage);
  assert.equal(pulled.ok, true);
  assert.equal(pulled.config.profiles[0].username, 'alice');
  assert.equal(pulled.config.profiles[0].password, 's3cr3t!');

  // Fresh device pulls from sync automatically via loadConfig
  const deviceB = {
    local: createMemoryArea(),
    sync: storage.sync,
  };
  const loadedB = await loadConfig(deviceB);
  assert.equal(loadedB.source, 'sync');
  assert.equal(loadedB.config.autoSwitch.rules.length, 3);

  // Sync disabled stays local-only
  await setSyncState({ enabled: false }, deviceB);
  const localOnlyCfg = normalizeConfig({
    ...loadedB.config,
    activeProfileId: BUILTIN_PROFILE_IDS.DIRECT,
  });
  await saveConfig(localOnlyCfg, deviceB);
  const stillRemote = await readConfigFromSync(deviceB);
  assert.notEqual(stillRemote.config.activeProfileId, BUILTIN_PROFILE_IDS.DIRECT);

  // Surrogate pair safety when chunking emoji strings
  const emojiPayload = '😀'.repeat(1800);
  const emojiChunks = splitIntoSyncChunks(emojiPayload, 1000);
  assert.equal(emojiChunks.join(''), emojiPayload);
  for (const chunk of emojiChunks) {
    assert.ok(!/[\uD800-\uDBFF]$/.test(chunk), 'chunk must not end on unpaired high surrogate');
  }

  // Quota overflow check (>100KB)
  const hugeCfg = createDefaultConfig();
  for (let i = 0; i < 1600; i += 1) {
    hugeCfg.autoSwitch.rules.push({
      id: `huge_${i}`,
      enabled: true,
      matchType: 'domain-suffix',
      pattern: `very-long-domain-name-to-exceed-quota-${i}.example-corporation.com`,
      profileId: 'proxy_default',
    });
  }
  const hugeRes = await writeConfigToSync(hugeCfg, storage);
  assert.equal(hugeRes.ok, false);
  assert.match(hugeRes.error, /100 KB/);
});

test('i18n parity, toolbar icon renderer, CSS/overlay invariants, and store packager', () => {
  assert.deepEqual(
    Object.keys(MESSAGES['zh-CN']).sort(),
    Object.keys(MESSAGES.en).sort(),
    'zh-CN and en message catalogs must stay in parity'
  );
  assert.equal(resolveLanguage('en', 'zh-CN'), 'en');
  assert.equal(resolveLanguage('sync', 'zh-TW'), 'zh-CN');
  assert.equal(resolveLanguage('sync', 'en-US'), 'en');
  assert.equal(
    t('zh-CN', 'toastSwitched', { target: 'github.com', policy: 'Proxy' }),
    'github.com 已设为 Proxy'
  );

  const ops = [];
  const mockCtx = {
    clearRect: () => {},
    save: () => {},
    restore: () => {},
    scale: () => {},
    beginPath: () => {},
    moveTo: () => {},
    lineTo: () => {},
    quadraticCurveTo: () => {},
    arc: () => {},
    roundRect: () => {},
    closePath: () => {},
    fill: () => ops.push('fill'),
    stroke: () => ops.push('stroke'),
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineJoin: '',
    lineCap: '',
  };
  for (const status of ['direct', 'system', 'auto', 'proxy', 'pac', 'reject', 'failed', 'conflict']) {
    ops.length = 0;
    drawToolbarIcon(mockCtx, 32, status);
    assert.ok(ops.includes('fill'));
    assert.ok(ops.includes('stroke'));
  }
  assert.equal(accentColorHex(0), '#0066cc');
  assert.ok(icon('cloud').includes('<svg'));
  assert.ok(icon('settings').includes('<svg'));

  const css = fs.readFileSync(path.join(EXT_ROOT, 'styles/popup.css'), 'utf8');
  const tokens = fs.readFileSync(path.join(EXT_ROOT, 'styles/tokens.css'), 'utf8');
  const overlay = fs.readFileSync(path.join(EXT_ROOT, 'content/overlay.js'), 'utf8');
  assert.ok(!/max-height\s*:[^;]*100vh/i.test(css));
  assert.match(css, /\.app-shell\s*\{[\s\S]*?max-height:\s*600px;/);
  assert.match(tokens, /--radius-window\s*:\s*16px;/);
  assert.match(overlay, /border-radius\s*:\s*16px;/);
  assert.match(overlay, /attachShadow\(\{\s*mode:\s*'closed'\s*\}\)/);

  const entries = collectStoreEntries(EXT_ROOT);
  const names = entries.map((e) => e.name);
  assert.ok(names.includes('manifest.json'));
  assert.ok(names.includes('popup.html'));
  assert.ok(names.includes('options.html'));
  assert.ok(names.includes('shared/proxy.js'));
  assert.ok(names.includes('shared/sync_storage.js'));
  assert.ok(names.includes('options/options.js'));
  assert.ok(names.includes('styles/options.css'));
  assert.ok(!names.some((n) => n.startsWith('tests/') || n.startsWith('store/') || n === 'README.md'));

  const packagedManifest = JSON.parse(
    entries.find((e) => e.name === 'manifest.json').data.toString('utf8')
  );
  assert.equal(packagedManifest.key, undefined);
  assert.equal(packagedManifest.manifest_version, 3);

  const zip = buildZipBuffer(entries);
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50);
});
