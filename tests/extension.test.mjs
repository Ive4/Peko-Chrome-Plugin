import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BUILTIN_POLICIES,
  DEFAULT_EXTENSION_ID,
  NATIVE_HOST_NAME,
  POLICY_LAYERS,
  RULE_SCOPES,
  buildInstallCommand,
  buildRuleScopePayload,
  canInjectOverlayUrl,
  classifyNativeError,
  collectProxyTargets,
  delayQualityClass,
  detectCallerApp,
  extractHostFromUrl,
  filterProxyTargets,
  findMatchingSiteRule,
  formatBytes,
  formatDelay,
  formatGroupKind,
  formatLayerLabel,
  formatNodeProtocol,
  formatScopeLabel,
  isInspectableUrl,
  normalizeRuleScope,
  normalizeSiteTarget,
  resolveActionMode,
  scopeMatchesKind,
  siteTargetsMatch,
  supportsRuleScopes,
} from '../shared/domain.js';
import { MESSAGES, resolveLanguage, t } from '../shared/i18n.js';
import { drawToolbarIcon, icon } from '../shared/brand.js';
import { buildZipBuffer, collectStoreEntries } from '../scripts/package-store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = path.resolve(__dirname, '..');
const SIBLING_PEKO_HOST = path.resolve(
  EXT_ROOT,
  '..',
  'Clash-of-Rust',
  'crates/client-runtime/src/platform/browser_host.rs'
);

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

test('manifest.json stays MV3, omits proxy permission, and pins extension ID matching Rust host', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.ok(Array.isArray(manifest.permissions));
  assert.ok(!manifest.permissions.includes('proxy'), 'extension must never declare chrome.proxy');
  assert.deepEqual(manifest.permissions.slice().sort(), [
    'nativeMessaging',
    'scripting',
    'storage',
    'tabs',
    'webRequest',
  ]);
  assert.equal(manifest.action?.default_popup, undefined, 'dual mode uses action.onClicked instead of default_popup');
  assert.deepEqual(manifest.web_accessible_resources, [
    {
      resources: ['popup.html'],
      matches: ['http://*/*', 'https://*/*'],
    },
  ]);
  assert.ok(typeof manifest.key === 'string' && manifest.key.length > 100);

  const derivedId = deriveChromeExtensionId(manifest.key);
  assert.equal(derivedId, DEFAULT_EXTENSION_ID);

  if (fs.existsSync(SIBLING_PEKO_HOST)) {
    const rustHost = fs.readFileSync(SIBLING_PEKO_HOST, 'utf8');
    assert.ok(
      rustHost.includes(`DEFAULT_EXTENSION_ID: &str = "${derivedId}"`),
      `Rust DEFAULT_EXTENSION_ID must match derived ID ${derivedId}`
    );
    assert.ok(rustHost.includes(`NATIVE_HOST_NAME: &str = "${NATIVE_HOST_NAME}"`));
  }

  for (const size of ['16', '32', '48', '128']) {
    const iconPath = path.join(EXT_ROOT, manifest.icons[size]);
    assert.ok(fs.existsSync(iconPath), `missing icon ${iconPath}`);
  }
});

test('domain helpers extract hosts safely and classify native errors', () => {
  assert.equal(isInspectableUrl('https://docs.github.com/en'), true);
  assert.equal(isInspectableUrl('http://127.0.0.1:8080/'), true);
  assert.equal(isInspectableUrl('chrome://extensions'), false);
  assert.equal(isInspectableUrl('about:blank'), false);

  assert.equal(canInjectOverlayUrl('https://github.com/Ive4'), true);
  assert.equal(canInjectOverlayUrl('http://127.0.0.1:8080/status'), true);
  assert.equal(canInjectOverlayUrl('chrome://extensions'), false);
  assert.equal(canInjectOverlayUrl('edge://settings'), false);
  assert.equal(canInjectOverlayUrl('about:blank'), false);
  assert.equal(canInjectOverlayUrl('file:///tmp/test.html'), false);
  assert.equal(canInjectOverlayUrl('https://chromewebstore.google.com/detail/foo'), false);
  assert.equal(canInjectOverlayUrl('https://chrome.google.com/webstore/detail/foo'), false);
  assert.equal(canInjectOverlayUrl('https://microsoftedge.microsoft.com/addons/detail/foo'), false);
  assert.equal(canInjectOverlayUrl('https://addons.opera.com/en/extensions/'), false);

  assert.equal(resolveActionMode('chrome://newtab'), 'none');
  assert.equal(resolveActionMode('chrome://extensions'), 'none');
  assert.equal(resolveActionMode('edge://settings'), 'none');
  assert.equal(resolveActionMode('about:blank'), 'none');
  assert.equal(resolveActionMode('file:///tmp/test.html'), 'none');
  assert.equal(resolveActionMode(''), 'none');
  assert.equal(
    resolveActionMode('chrome://extensions', { hasMainError: true, injectionFailed: true }),
    'none'
  );
  assert.equal(resolveActionMode('https://github.com/Ive4'), 'overlay');
  assert.equal(resolveActionMode('http://127.0.0.1:8080/status'), 'overlay');
  assert.equal(resolveActionMode('https://chromewebstore.google.com/detail/foo'), 'popup');
  assert.equal(resolveActionMode('https://chrome.google.com/webstore/detail/foo'), 'popup');
  assert.equal(resolveActionMode('https://microsoftedge.microsoft.com/addons/detail/foo'), 'popup');
  assert.equal(resolveActionMode('https://addons.opera.com/en/extensions/'), 'popup');
  assert.equal(resolveActionMode('https://github.com/Ive4', { hasMainError: true }), 'popup');
  assert.equal(resolveActionMode('https://github.com/Ive4', { injectionFailed: true }), 'popup');

  assert.equal(extractHostFromUrl('https://Docs.GitHub.COM.:443/a'), 'docs.github.com');
  assert.equal(extractHostFromUrl('http://[2001:db8::1]:8443/path'), '2001:db8::1');
  assert.equal(extractHostFromUrl('chrome://settings'), null);

  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KiB');
  assert.equal(formatDelay(42.6), '43 ms');
  assert.equal(formatDelay(0), null);

  assert.equal(buildInstallCommand(DEFAULT_EXTENSION_ID), 'peko-cli browser install');
  assert.equal(
    buildInstallCommand('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'),
    'peko-cli browser install --extension-id aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  );

  assert.equal(
    classifyNativeError('Specified native messaging host not found.'),
    'host_not_found'
  );
  assert.equal(classifyNativeError('Peko 后台未运行'), 'peko_not_running');
  assert.equal(classifyNativeError('请先关闭 Claude 保护'), 'protected');
});

test('i18n resolves language preference and formats concise site prompts', () => {
  assert.equal(resolveLanguage('en', 'zh-CN', 'zh-CN'), 'en');
  assert.equal(resolveLanguage('sync', 'zh-CN', 'en-US'), 'zh-CN');
  assert.equal(resolveLanguage('sync', 'system', 'zh-TW'), 'zh-CN');
  assert.equal(resolveLanguage('sync', 'system', 'en-US'), 'en');

  assert.equal(
    t('zh-CN', 'toastSwitched', { target: 'github.com', policy: '代理' }),
    'github.com 已切换为代理'
  );
  assert.equal(
    t('en', 'toastSwitched', { target: 'github.com', policy: 'Proxy' }),
    'github.com → Proxy'
  );
  assert.equal(t('zh-CN', 'failTitle'), '无法访问此网站');
});

test('toolbar icon renderer draws all status states and popup keeps minimal icon set', () => {
  const ops = [];
  const mockCtx = {
    clearRect: (...args) => ops.push(['clearRect', args]),
    save: () => ops.push(['save']),
    restore: () => ops.push(['restore']),
    scale: (...args) => ops.push(['scale', args]),
    beginPath: () => ops.push(['beginPath']),
    moveTo: () => {},
    lineTo: () => {},
    quadraticCurveTo: () => {},
    arc: () => {},
    roundRect: () => {},
    closePath: () => {},
    fill: () => ops.push(['fill']),
    stroke: () => ops.push(['stroke']),
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineJoin: '',
    lineCap: '',
  };
  for (const status of ['offline', 'stopped', 'guard', 'proxy', 'direct', 'reject', 'failed', 'unknown']) {
    ops.length = 0;
    drawToolbarIcon(mockCtx, 32, status);
    assert.ok(ops.some((op) => op[0] === 'fill'));
    assert.ok(ops.some((op) => op[0] === 'stroke'));
  }
  assert.ok(icon('alert').includes('<svg'));
  assert.ok(icon('globe').includes('<svg'));
});

test('popup.css avoids 100vh max-height trap and overlay keeps 16px closed Shadow DOM rounded window', () => {
  const css = fs.readFileSync(path.join(EXT_ROOT, 'styles/popup.css'), 'utf8');
  const tokens = fs.readFileSync(path.join(EXT_ROOT, 'styles/tokens.css'), 'utf8');
  const overlay = fs.readFileSync(path.join(EXT_ROOT, 'content/overlay.js'), 'utf8');
  assert.ok(!/max-height\s*:[^;]*100vh/i.test(css), 'max-height must not depend on 100vh in popup');
  assert.match(css, /\.app-shell\s*\{[\s\S]*?max-height:\s*600px;/);
  assert.ok(!/scrollbar-width\s*:/i.test(css), 'keep webkit-scrollbar styling active in Chromium');
  assert.match(tokens, /--radius-window\s*:\s*16px;/);
  assert.match(overlay, /border-radius\s*:\s*16px;/);
  assert.match(overlay, /attachShadow\(\{\s*mode:\s*'closed'\s*\}\)/);
});

test('store packager omits manifest key, excludes dev/doc files, and emits valid zip', () => {
  const entries = collectStoreEntries(EXT_ROOT);
  const names = entries.map((e) => e.name);
  assert.ok(names.includes('manifest.json'));
  assert.ok(names.includes('popup.html'));
  assert.ok(names.includes('background/service_worker.js'));
  assert.ok(names.includes('content/overlay.js'));
  assert.ok(!names.some((n) => n.startsWith('tests/') || n.startsWith('store/') || n === 'README.md'));

  const packagedManifest = JSON.parse(
    entries.find((e) => e.name === 'manifest.json').data.toString('utf8')
  );
  assert.equal(packagedManifest.key, undefined, 'Chrome Web Store upload must strip key');
  assert.equal(packagedManifest.manifest_version, 3);

  const zip = buildZipBuffer(entries);
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50);
});

test('collectProxyTargets deduplicates nodes, excludes GLOBAL/provider-only nodes, and resolves default policy', () => {
  assert.ok(BUILTIN_POLICIES.has('GLOBAL'));
  const inspectInput = {
    policies: ['DIRECT', 'REJECT', 'Proxy', 'Auto', 'HK-01', 'JP-02', 'LB-Group'],
    groups: [
      {
        name: 'GLOBAL',
        kind: 'Selector',
        now: 'Proxy',
        resolved_leaf: 'HK-01',
        selectable: true,
        members: [{ name: 'Proxy', is_group: true }],
      },
      {
        name: 'Proxy',
        kind: 'Selector',
        now: 'Auto',
        resolved_leaf: 'HK-01',
        delay: 85,
        selectable: true,
        members: [
          { name: 'Auto', is_group: true, delay: 85 },
          { name: 'HK-01', kind: 'Shadowsocks', delay: 85, is_group: false },
          { name: 'JP-02', kind: '', delay: null, is_group: false },
          { name: 'ProviderOnly-Node', kind: 'Trojan', delay: 110, is_group: false },
          { name: 'DIRECT', is_group: false },
        ],
      },
      {
        name: 'Auto',
        kind: 'URLTest',
        now: 'HK-01',
        resolved_leaf: 'HK-01',
        delay: 85,
        selectable: false,
        members: [
          { name: 'HK-01', kind: '', delay: null, is_group: false },
          { name: 'JP-02', kind: 'Hysteria2', delay: 140, is_group: false },
        ],
      },
    ],
  };

  const targets = collectProxyTargets(inspectInput);

  assert.equal(targets.defaultPolicy, 'Proxy');
  assert.equal(targets.hasUnroutableProviderNodes, true);
  assert.equal(targets.categories.length, 1);
  assert.equal(targets.allItems.length, 5);
  assert.deepEqual(
    targets.groups.map((g) => g.name),
    ['Proxy', 'Auto']
  );
  assert.equal(targets.groups[0].resolvedLeaf, 'HK-01');
  assert.equal(targets.groups[0].memberCount, 5);

  assert.deepEqual(
    targets.nodes.map((n) => n.name),
    ['HK-01', 'JP-02', 'LB-Group']
  );
  assert.deepEqual(targets.nodes[0].groups, ['Proxy', 'Auto']);
  assert.equal(targets.nodes[0].type, 'node');
  assert.equal(targets.nodes[0].proxyKind, 'Shadowsocks');
  assert.equal(targets.nodes[0].delay, 85);
  assert.equal(targets.allByName.get('JP-02')?.delay, 140);
  assert.equal(targets.allByName.get('JP-02')?.proxyKind, 'Hysteria2');
  assert.equal(targets.allByName.get('ProviderOnly-Node'), undefined);

  // Input member objects must not be mutated during metadata enrichment.
  const proxyJpMember = inspectInput.groups[1].members[2];
  assert.equal(proxyJpMember.delay, null);
  assert.equal(proxyJpMember.kind, '');

  const stoppedTargets = collectProxyTargets({
    policies: ['DIRECT', 'REJECT', 'US-Node'],
    groups: [],
  });
  assert.equal(stoppedTargets.defaultPolicy, 'US-Node');
  assert.deepEqual(stoppedTargets.nodes.map((n) => n.name), ['US-Node']);
  assert.equal(stoppedTargets.hasUnroutableProviderNodes, false);
});

test('collectProxyTargets builds multi-profile categories and orders items cleanly', () => {
  const targets = collectProxyTargets({
    peko: { active_profile: { id: 'p-main', name: 'Main' } },
    profiles: [
      { id: 'p-main', name: 'Main' },
      { id: 'p-work', name: 'Work' },
      { id: 'p-media', name: 'Media' },
    ],
    policies: ['DIRECT', 'REJECT', 'Proxy', 'Auto', 'HK-01'],
    groups: [
      { name: 'GLOBAL', kind: 'Selector', members: [] },
      {
        name: 'Proxy',
        kind: 'Selector',
        now: 'HK-01',
        resolved_leaf: 'HK-01',
        delay: 75,
        selectable: true,
        members: [{ name: 'HK-01', kind: 'Shadowsocks', delay: 75, is_group: false }],
      },
      {
        name: 'Auto',
        kind: 'URLTest',
        now: 'HK-01',
        resolved_leaf: 'HK-01',
        delay: 80,
        selectable: false,
        members: [{ name: 'HK-01', kind: 'Shadowsocks', delay: 80, is_group: false }],
      },
    ],
    site_targets: [
      { kind: 'profile', name: 'Media', profile_id: 'p-media', profile_name: 'Media' },
      { kind: 'node', name: 'JP-Media', profile_id: 'p-media', profile_name: 'Media', proxy_kind: 'Trojan', delay: 130 },
      { kind: 'load_balance_group', name: 'LB-Fast', resolved_leaf: 'US-01', delay: 95, proxy_kind: 'load-balance' },
      { kind: 'node', name: 'HK-01', profile_id: 'p-work', profile_name: 'Work', proxy_kind: 'VLESS', delay: 60 },
      { kind: 'group', name: 'Proxy', profile_id: 'p-work', profile_name: 'Work', proxy_kind: 'Selector', resolved_leaf: 'HK-01' },
      { kind: 'profile', name: 'Work', profile_id: 'p-work', profile_name: 'Work' },
      { kind: 'group', name: 'Auto', profile_id: 'p-main', profile_name: 'Main', is_current_profile: true },
      { kind: 'group', name: 'Proxy', profile_id: 'p-main', profile_name: 'Main', is_current_profile: true },
      { kind: 'node', name: 'HK-01', profile_id: 'p-main', profile_name: 'Main', is_current_profile: true },
    ],
  });

  assert.deepEqual(
    targets.categories.map((c) => c.key),
    ['current', 'lb', 'sub:p-work', 'sub:p-media']
  );
  assert.deepEqual(
    targets.categories[0].items.map((i) => `${i.type}:${i.name}`),
    ['group:Proxy', 'group:Auto', 'node:HK-01']
  );
  assert.deepEqual(
    targets.categories[2].items.map((i) => `${i.type}:${i.name}`),
    ['profile:Work', 'group:Proxy', 'node:HK-01']
  );
  assert.equal(targets.defaultPolicy, 'Proxy');
  assert.equal(targets.allByName.get('Proxy')?.isCurrentProfile, true);
  assert.equal(targets.allByName.get('LB-Fast')?.type, 'load_balance_group');
  targets.allItems.forEach((item, idx) => {
    assert.equal(item.flatIndex, idx);
  });

  const nodeOnlyDefault = collectProxyTargets({
    peko: { active_profile: { id: 'p-main', name: 'Main' } },
    site_targets: [
      { kind: 'load_balance_group', name: 'LB-Backup', delay: 110 },
      { kind: 'node', name: 'DirectNode', profile_id: 'p-main', is_current_profile: true },
    ],
  });
  assert.equal(nodeOnlyDefault.defaultPolicy, 'DirectNode');

  const lbOnlyDefault = collectProxyTargets({
    peko: { active_profile: { id: 'p-main', name: 'Main' } },
    site_targets: [{ kind: 'load_balance_group', name: 'LB-Only', delay: 110 }],
  });
  assert.equal(lbOnlyDefault.defaultPolicy, 'LB-Only');
});

test('normalizeSiteTarget and siteTargetsMatch handle profile scoping and fingerprints', () => {
  assert.equal(normalizeSiteTarget(null, 'p-main'), null);
  assert.equal(normalizeSiteTarget({ kind: '' }, 'p-main'), null);

  const normalizedNode = normalizeSiteTarget(
    { kind: 'node', name: 'HK-01', profile_id: 'p-main', fingerprint: 'abc' },
    'p-main'
  );
  assert.equal(normalizedNode.profile_id, '');

  const normalizedProfile = normalizeSiteTarget(
    { kind: 'profile', name: 'Main', profile_id: 'p-main' },
    'p-main'
  );
  assert.equal(normalizedProfile.profile_id, 'p-main');

  assert.equal(
    siteTargetsMatch(
      { kind: 'node', name: 'HK-01', profile_id: '' },
      { kind: 'node', name: 'HK-01', profile_id: 'p-main' },
      'p-main'
    ),
    true
  );
  assert.equal(
    siteTargetsMatch(
      { kind: 'node', name: 'HK-01', profile_id: 'p-main' },
      { kind: 'node', name: 'HK-01', profile_id: 'p-work' },
      'p-main'
    ),
    false
  );
  assert.equal(
    siteTargetsMatch(
      { kind: 'node', name: 'HK-01', profile_id: 'p-work', fingerprint: 'fp-1' },
      { kind: 'node', name: 'HK-01', profile_id: 'p-work', fingerprint: 'fp-2' },
      'p-main'
    ),
    false
  );
  assert.equal(
    siteTargetsMatch(
      { kind: 'node', name: 'HK-01', profile_id: 'p-work', fingerprint: 'fp-1' },
      { kind: 'node', name: 'HK-01', profile_id: 'p-work' },
      'p-main'
    ),
    true
  );
  assert.equal(
    siteTargetsMatch(
      { kind: 'profile', profile_id: 'p-work', name: 'Work' },
      { kind: 'profile', profile_id: 'p-work', name: 'Renamed' },
      'p-main'
    ),
    true
  );
  assert.equal(
    siteTargetsMatch(
      { kind: 'profile', profile_id: '' },
      { kind: 'profile', profile_id: '' },
      'p-main'
    ),
    false
  );
});

test('filterProxyTargets filters by query and tab, and stably sorts by delay', () => {
  const targets = {
    groups: [
      { name: 'Proxy', kind: 'Selector', now: 'HK-01', resolvedLeaf: 'HK-01', delay: 190 },
      { name: 'Streaming', kind: 'URLTest', now: 'US-01', resolvedLeaf: 'US-01', delay: null },
    ],
    nodes: [
      { name: 'JP-02', kind: 'Hysteria2', delay: null, groups: ['Proxy'] },
      { name: 'US-01', kind: 'Trojan', delay: 240, groups: ['Streaming'] },
      { name: 'HK-01', kind: 'Shadowsocks', delay: 65, groups: ['Proxy'] },
      { name: 'SG-03', kind: 'VLESS', delay: null, groups: ['Proxy'] },
    ],
  };

  const byGroup = filterProxyTargets(targets, { query: 'streaming', tab: 'all' });
  assert.deepEqual(byGroup.groups.map((g) => g.name), ['Streaming']);
  assert.deepEqual(byGroup.nodes.map((n) => n.name), ['US-01']);

  const byLeaf = filterProxyTargets(targets, { query: 'hk-01', tab: 'groups' });
  assert.deepEqual(byLeaf.groups.map((g) => g.name), ['Proxy']);
  assert.deepEqual(byLeaf.nodes, []);

  const sortedNodes = filterProxyTargets(targets, { tab: 'nodes', sortByDelay: true });
  assert.deepEqual(sortedNodes.groups, []);
  assert.deepEqual(
    sortedNodes.nodes.map((n) => n.name),
    ['HK-01', 'US-01', 'JP-02', 'SG-03']
  );
  // Original order must remain untouched.
  assert.deepEqual(
    targets.nodes.map((n) => n.name),
    ['JP-02', 'US-01', 'HK-01', 'SG-03']
  );
});

test('filterProxyTargets scopes by category when query is empty and searches across profiles when query is set', () => {
  const multiTargets = collectProxyTargets({
    peko: { active_profile: { id: 'p-main', name: 'Main' } },
    profiles: [
      { id: 'p-main', name: 'Main' },
      { id: 'p-work', name: 'Work' },
    ],
    site_targets: [
      { kind: 'group', name: 'MainSel', profile_id: 'p-main', profile_name: 'Main', is_current_profile: true, delay: 180 },
      { kind: 'node', name: 'SG-Main', profile_id: 'p-main', profile_name: 'Main', is_current_profile: true, proxy_kind: '', delay: null },
      { kind: 'node', name: 'HK-01', profile_id: 'p-main', profile_name: 'Main', is_current_profile: true, proxy_kind: 'Shadowsocks', delay: 210 },
      { kind: 'load_balance_group', name: 'LB-Route', resolved_leaf: 'US-Leaf', delay: 90 },
      { kind: 'profile', name: 'Work', profile_id: 'p-work', profile_name: 'Work' },
      { kind: 'group', name: 'WorkSel', profile_id: 'p-work', profile_name: 'Work', proxy_kind: 'Selector', resolved_leaf: 'HK-01' },
      { kind: 'node', name: 'HK-01', profile_id: 'p-work', profile_name: 'Work', proxy_kind: 'Hysteria2', delay: 75 },
    ],
  });

  const currentOnly = filterProxyTargets(multiTargets, { categoryKey: 'current', query: '' });
  assert.equal(currentOnly.isCrossProfileSearch, false);
  assert.deepEqual(currentOnly.groups.map((g) => g.name), ['MainSel']);
  assert.deepEqual(currentOnly.nodes.map((n) => n.name), ['SG-Main', 'HK-01']);
  assert.equal(currentOnly.profiles.length, 0);

  const workOnly = filterProxyTargets(multiTargets, { categoryKey: 'sub:p-work', query: '' });
  assert.equal(workOnly.isCrossProfileSearch, false);
  assert.deepEqual(workOnly.profiles.map((p) => p.profileId), ['p-work']);
  assert.deepEqual(workOnly.groups.map((g) => g.name), ['WorkSel']);
  assert.deepEqual(workOnly.nodes.map((n) => n.name), ['HK-01']);

  const crossByName = filterProxyTargets(multiTargets, { categoryKey: 'current', query: 'hk-01' });
  assert.equal(crossByName.isCrossProfileSearch, true);
  assert.deepEqual(
    crossByName.nodes.map((n) => `${n.profileId || 'current'}:${n.name}`),
    ['current:HK-01', 'p-work:HK-01']
  );
  assert.deepEqual(crossByName.groups.map((g) => g.name), ['WorkSel']);

  const crossByProfile = filterProxyTargets(multiTargets, { categoryKey: 'current', query: 'work' });
  assert.equal(crossByProfile.isCrossProfileSearch, true);
  assert.equal(crossByProfile.profiles.length, 1);

  const crossByLeaf = filterProxyTargets(multiTargets, { categoryKey: 'current', query: 'us-leaf' });
  assert.equal(crossByLeaf.isCrossProfileSearch, true);
  assert.deepEqual(crossByLeaf.lbGroups.map((l) => l.name), ['LB-Route']);

  const crossByProto = filterProxyTargets(multiTargets, { categoryKey: 'current', query: 'hysteria2' });
  assert.equal(crossByProto.isCrossProfileSearch, true);
  assert.deepEqual(crossByProto.nodes.map((n) => n.profileId), ['p-work']);

  // Searching "node" must not match items with empty proxyKind solely via internal kind === "node".
  const literalNodeSearch = filterProxyTargets(multiTargets, { categoryKey: 'current', query: 'node' });
  assert.equal(literalNodeSearch.nodes.length, 0);

  const groupsTab = filterProxyTargets(multiTargets, { categoryKey: 'sub:p-work', tab: 'groups' });
  assert.deepEqual(groupsTab.profiles, []);
  assert.deepEqual(groupsTab.nodes, []);
  assert.deepEqual(groupsTab.groups.map((g) => g.name), ['WorkSel']);

  const nodesSorted = filterProxyTargets(multiTargets, {
    categoryKey: 'current',
    tab: 'nodes',
    sortByDelay: true,
  });
  assert.deepEqual(nodesSorted.groups, []);
  assert.deepEqual(nodesSorted.nodes.map((n) => n.name), ['HK-01', 'SG-Main']);
  // Original category array order remains untouched.
  assert.deepEqual(
    multiTargets.categories[0].items.filter((i) => i.type === 'node').map((n) => n.name),
    ['SG-Main', 'HK-01']
  );
});

test('extension keeps proxy control strictly per-site without global mode switching', () => {
  const sw = fs.readFileSync(path.join(EXT_ROOT, 'background/service_worker.js'), 'utf8');
  const popup = fs.readFileSync(path.join(EXT_ROOT, 'popup/popup.js'), 'utf8');
  assert.ok(!sw.includes('set_mode'), 'service_worker.js must not expose set_mode');
  assert.ok(!popup.includes('set_mode'), 'popup.js must not invoke set_mode');
  assert.ok(!popup.includes('set-rule-mode'), 'popup.js must not render set-rule-mode action');
});

test('extension avoids standalone fallback windows and uses native popup only for restricted web pages', () => {
  const sw = fs.readFileSync(path.join(EXT_ROOT, 'background/service_worker.js'), 'utf8');
  const popup = fs.readFileSync(path.join(EXT_ROOT, 'popup/popup.js'), 'utf8');
  const css = fs.readFileSync(path.join(EXT_ROOT, 'styles/popup.css'), 'utf8');

  assert.ok(!sw.includes('chrome.windows.create'), 'service_worker.js must not open standalone popup windows');
  assert.ok(!sw.includes('fallbackWindowId'), 'service_worker.js must not track standalone fallbackWindowId');
  assert.ok(!sw.includes('resize_fallback_window'), 'service_worker.js must not expose resize_fallback_window');
  assert.ok(sw.includes('chrome.action.setPopup'), 'service_worker.js must manage per-tab native popup binding');
  assert.ok(sw.includes('resolveActionMode'), 'service_worker.js must route click behavior via resolveActionMode');

  assert.ok(!popup.includes('resize_fallback_window'), 'popup.js must not call resize_fallback_window');
  assert.ok(!popup.includes("VIEW_MODE === 'window'"), 'popup.js must not handle standalone window mode');
  assert.ok(!css.includes('data-mode="window"'), 'popup.css must not contain data-mode="window" rules');
});

test('delayQualityClass, formatGroupKind, formatNodeProtocol, icons, and i18n parity', () => {
  assert.equal(delayQualityClass(120), 'is-good');
  assert.equal(delayQualityClass(350), '');
  assert.equal(delayQualityClass(650), 'is-slow');
  assert.equal(delayQualityClass(null), '');

  assert.equal(formatGroupKind('Selector'), 'selector');
  assert.equal(formatGroupKind('url-test'), 'urltest');
  assert.equal(formatGroupKind('Fallback'), 'fallback');
  assert.equal(formatGroupKind('load-balance'), 'loadbalance');
  assert.equal(formatGroupKind('Direct'), '');

  assert.equal(formatNodeProtocol('Shadowsocks'), 'SS');
  assert.equal(formatNodeProtocol('Hysteria2'), 'HY2');
  assert.equal(formatNodeProtocol('WireGuard'), 'WG');
  assert.equal(formatNodeProtocol('Trojan'), 'Trojan');
  assert.equal(formatNodeProtocol('VeryLongCustomProtocolName'), '');

  assert.ok(icon('search').includes('<svg'));
  assert.ok(icon('zap').includes('<svg'));

  assert.deepEqual(
    Object.keys(MESSAGES['zh-CN']).sort(),
    Object.keys(MESSAGES.en).sort(),
    'zh-CN and en message catalogs must stay in parity'
  );
  assert.equal(
    t('zh-CN', 'toastNodeSwitched', { target: 'github.com', policy: 'HK-01' }),
    'github.com 已切换节点：HK-01'
  );
  assert.equal(
    t('en', 'toastNodeSwitched', { target: 'github.com', policy: 'HK-01' }),
    'github.com → HK-01'
  );
});

test('rule scopes, caller app detection, layer formatting, and legacy capability detection', () => {
  assert.deepEqual(RULE_SCOPES, ['app', 'global', 'pinned']);
  assert.deepEqual(POLICY_LAYERS, ['pinned', 'app_site', 'global_site', 'app_default', 'subscription']);

  assert.deepEqual(normalizeRuleScope(undefined), { kind: 'global' });
  assert.deepEqual(normalizeRuleScope(null), { kind: 'global' });
  assert.deepEqual(normalizeRuleScope({ kind: 'unknown' }), { kind: 'global' });
  assert.deepEqual(normalizeRuleScope({ kind: 'pinned' }), { kind: 'pinned' });
  assert.deepEqual(normalizeRuleScope({ kind: 'global' }), { kind: 'global' });
  assert.deepEqual(normalizeRuleScope({ kind: 'app', app: '   ' }), { kind: 'global' });
  assert.deepEqual(normalizeRuleScope({ kind: 'app', app: '  Google Chrome  ' }), {
    kind: 'app',
    app: 'Google Chrome',
  });

  assert.equal(detectCallerApp(null), '');
  assert.equal(detectCallerApp({ caller_app: '  Arc  ' }), 'Arc');
  assert.equal(detectCallerApp({ caller_app: '   ', site: { caller_app: ' Google Chrome ' } }), 'Google Chrome');

  const legacyInspect = {
    peko: { running: true, mode: 'rule' },
    site: { host: 'github.com', root_domain: 'github.com', matching_custom_rules: [{ id: '1', kind: 'DOMAIN-SUFFIX', payload: 'github.com', policy: 'Proxy', enabled: true }] },
    custom_rules: [{ id: '1', kind: 'DOMAIN-SUFFIX', payload: 'github.com', policy: 'Proxy', enabled: true }],
  };
  assert.equal(supportsRuleScopes(legacyInspect), false);
  assert.equal(supportsRuleScopes({}), false);
  assert.equal(supportsRuleScopes({ routing_pipeline_order: 'default' }), true);
  assert.equal(supportsRuleScopes({ caller_app: 'Google Chrome' }), true);
  assert.equal(supportsRuleScopes({ site: { rule_layer: 'subscription' } }), true);
  assert.equal(supportsRuleScopes({ site: { matched_scope: { kind: 'global' } } }), true);
  assert.equal(supportsRuleScopes({ custom_rules: [{ id: '1', scope: { kind: 'global' } }] }), true);
  assert.equal(
    supportsRuleScopes({ site: { matching_custom_rules: [{ id: '1', scope: { kind: 'pinned' } }] } }),
    true
  );

  assert.deepEqual(buildRuleScopePayload('pinned', ''), { kind: 'pinned' });
  assert.deepEqual(buildRuleScopePayload('global', 'Arc'), { kind: 'global' });
  assert.deepEqual(buildRuleScopePayload(undefined, 'Arc'), { kind: 'global' });
  assert.deepEqual(buildRuleScopePayload('app', '  Google Chrome  '), {
    kind: 'app',
    app: 'Google Chrome',
  });
  assert.equal(buildRuleScopePayload('app', ''), null);
  assert.equal(buildRuleScopePayload('app', '   '), null);

  assert.equal(formatScopeLabel(undefined, 'zh-CN'), '全局生效');
  assert.equal(formatScopeLabel({ kind: 'global' }, 'en'), 'Global');
  assert.equal(formatScopeLabel({ kind: 'pinned' }, 'zh-CN'), '置顶强控');
  assert.equal(formatScopeLabel({ kind: 'pinned' }, 'en'), 'Pinned');
  assert.equal(formatScopeLabel({ kind: 'app', app: 'Google Chrome' }, 'zh-CN'), '仅 Google Chrome');
  assert.equal(formatScopeLabel({ kind: 'app', app: 'Google Chrome' }, 'en'), 'Google Chrome only');

  assert.equal(formatLayerLabel('pinned', 'zh-CN'), '置顶覆写');
  assert.equal(formatLayerLabel('app_site', 'zh-CN'), '应用内网站');
  assert.equal(formatLayerLabel('global_site', 'zh-CN'), '全局网站');
  assert.equal(formatLayerLabel('app_default', 'zh-CN'), '应用分流');
  assert.equal(formatLayerLabel('subscription', 'zh-CN'), '订阅规则');
  assert.equal(formatLayerLabel('app_site', 'en'), 'App site');
  assert.equal(formatLayerLabel('unknown_layer', 'en'), '');

  assert.equal(scopeMatchesKind({ kind: 'pinned' }, 'pinned', ''), true);
  assert.equal(scopeMatchesKind(undefined, 'global', ''), true);
  assert.equal(scopeMatchesKind({ kind: 'app', app: 'Google Chrome.app' }, 'app', 'Google Chrome'), true);
  assert.equal(scopeMatchesKind({ kind: 'app', app: 'google chrome' }, 'app', 'Google Chrome'), true);
  assert.equal(scopeMatchesKind({ kind: 'app', app: 'Arc' }, 'app', 'Google Chrome'), false);
  assert.equal(scopeMatchesKind({ kind: 'app', app: 'Arc' }, 'app', ''), false);
});

test('findMatchingSiteRule matches orthogonal (matchScope, ruleScope) and keeps legacy fallback', () => {
  const scopedSite = {
    host: 'gist.github.com',
    root_domain: 'github.com',
    is_ip: false,
    caller_app: 'Google Chrome',
    rule_layer: 'app_site',
    matched_scope: { kind: 'app', app: 'Google Chrome' },
    matching_custom_rules: [
      {
        id: 'app-root',
        kind: 'DOMAIN-SUFFIX',
        payload: 'github.com',
        policy: 'DIRECT',
        enabled: true,
        scope: { kind: 'app', app: 'Google Chrome' },
        rule_layer: 'app_site',
      },
      {
        id: 'global-root',
        kind: 'DOMAIN-SUFFIX',
        payload: 'github.com',
        policy: 'Proxy',
        enabled: true,
        scope: { kind: 'global' },
        rule_layer: 'global_site',
      },
      {
        id: 'pinned-host',
        kind: 'DOMAIN',
        payload: 'gist.github.com',
        policy: 'REJECT',
        enabled: true,
        scope: { kind: 'pinned' },
        rule_layer: 'pinned',
      },
    ],
  };

  assert.equal(
    findMatchingSiteRule(scopedSite, 'domain-suffix', 'app', 'Google Chrome')?.id,
    'app-root'
  );
  assert.equal(
    findMatchingSiteRule(scopedSite, 'domain-suffix', 'global', 'Google Chrome')?.id,
    'global-root'
  );
  assert.equal(
    findMatchingSiteRule(scopedSite, 'domain-suffix', 'pinned', 'Google Chrome'),
    null
  );
  assert.equal(
    findMatchingSiteRule(scopedSite, 'domain', 'pinned', 'Google Chrome')?.id,
    'pinned-host'
  );
  assert.equal(findMatchingSiteRule(scopedSite, 'domain', 'app', 'Google Chrome'), null);
  assert.equal(findMatchingSiteRule(scopedSite, 'domain-suffix', 'app', 'Arc'), null);
  assert.equal(findMatchingSiteRule(scopedSite, 'domain-suffix', 'app', ''), null);

  const ipSite = {
    host: '2001:db8::1',
    root_domain: '2001:db8::1',
    is_ip: true,
    matching_custom_rules: [
      {
        id: 'ip6-pinned',
        kind: 'IP-CIDR6',
        payload: '2001:db8::1/128',
        policy: 'DIRECT',
        enabled: true,
        scope: { kind: 'pinned' },
      },
    ],
  };
  assert.equal(findMatchingSiteRule(ipSite, 'ip-cidr', 'pinned', '')?.id, 'ip6-pinned');
  assert.equal(findMatchingSiteRule(ipSite, 'ip-cidr', 'global', ''), null);

  // Legacy Peko (no scope/rule_layer/caller_app): single rule falls back across match granularity in global scope.
  const legacySite = {
    host: 'gist.github.com',
    root_domain: 'github.com',
    is_ip: false,
    matching_custom_rules: [
      {
        id: 'legacy-1',
        kind: 'DOMAIN-SUFFIX',
        payload: 'github.com',
        policy: 'DIRECT',
        enabled: true,
      },
    ],
  };
  assert.equal(findMatchingSiteRule(legacySite, 'domain-suffix', 'global', '')?.id, 'legacy-1');
  assert.equal(findMatchingSiteRule(legacySite, 'domain', 'global', '')?.id, 'legacy-1');
  assert.equal(findMatchingSiteRule(legacySite, 'domain-suffix', 'app', ''), null);
  assert.equal(
    findMatchingSiteRule(legacySite, 'domain', 'global', '', { supportsScopes: true }),
    null
  );
});

test('popup.js and service_worker.js gate rule scopes behind supportsRuleScopes and guard empty caller_app', () => {
  const popup = fs.readFileSync(path.join(EXT_ROOT, 'popup/popup.js'), 'utf8');
  const sw = fs.readFileSync(path.join(EXT_ROOT, 'background/service_worker.js'), 'utf8');

  assert.ok(popup.includes('supportsRuleScopes(state.inspect)'));
  assert.ok(popup.includes('findMatchingSiteRule'));
  assert.ok(popup.includes('buildRuleScopePayload'));
  assert.ok(popup.includes("action: 'set-rule-scope'") || popup.includes("case 'set-rule-scope'"));
  assert.ok(popup.includes('ruleScopeDirty'));
  assert.ok(sw.includes('formatSiteBadgeContext'));
});
