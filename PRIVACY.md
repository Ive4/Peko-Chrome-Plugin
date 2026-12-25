# Privacy Policy / 隐私政策

Last updated: 2026-12-25

## English

**Peko Switch** is a standalone Chrome proxy switcher and Auto Switch rule manager (Manifest V3). All proxy routing decisions happen locally inside your browser.

### 1. Data Accessed and Why
- **Proxy settings (`proxy`)**: Applies your chosen proxy mode (Direct, System, fixed proxy server, PAC script, or generated Auto Switch PAC script) to Chromium.
- **Configuration & Chrome Sync (`storage`)**: Stores your proxy profiles, Auto Switch rules, and UI preferences locally in `chrome.storage.local` and optionally syncs them across your signed-in Chrome browsers via `chrome.storage.sync`. You can disable Chrome Sync or exclude proxy credentials from sync at any time in Options.
- **Active tab hostname & load failures (`tabs`, `webRequest`, `<all_urls>`)**: Observes request hostnames and network error flags in memory per tab to display page sub-domains and one-click recovery prompts when a site fails to load. Page DOM content, cookies, form inputs, and response bodies are never read or collected.
- **Proxy authentication (`webRequestAuthProvider`)**: Supplies your configured proxy username and password exclusively to your configured proxy server when it requests authentication.

### 2. Data Storage and Sharing
- **No external telemetry or analytics**: Peko Switch does not send data to any third-party analytics, tracking, or developer servers.
- **Optional rule list downloads**: If you manually configure an online Rule List URL in Options, the extension fetches that URL directly and caches the parsed domains locally.
- **Ephemeral memory**: Observed tab sub-domains and failure flags live only in browser memory and are cleared when the tab navigates or closes.

---

## 简体中文

**Peko Switch** 是一款独立的浏览器代理切换与自动分流扩展（Manifest V3），所有代理分流判定均在浏览器本地完成。

### 1. 权限与数据处理说明
- **代理控制（`proxy`）**：根据你在扩展中选择的模式（直连、系统代理、代理服务器、PAC 脚本或自动切换 PAC）配置浏览器代理。
- **本地存储与 Chrome 云同步（`storage`）**：通过 `chrome.storage.local` 保存配置和本地规则列表缓存，并通过 `chrome.storage.sync` 在你登录同一 Chrome 账号的设备间同步情景模式、自动切换规则与界面偏好。你可以随时在选项页关闭云同步，或选择不同步代理账号密码。
- **当前标签页域名与失败监测（`tabs`、`webRequest`、`<all_urls>`）**：仅在内存中记录当前标签页请求的域名及连接失败状态，用于展示「本页域名」与访问异常一键切换提示。本扩展**不读取**网页正文 DOM、Cookie、表单内容或响应体。
- **代理身份认证（`webRequestAuthProvider`）**：仅在连接到你配置的代理服务器且对方要求认证时，提供你在本地设置的用户名和密码。

### 2. 数据留存与共享边界
- **无任何第三方统计或上报**：扩展不包含统计分析、埋点、广告或向开发者服务器上传数据的逻辑。
- **可选在线规则列表**：仅当你主动填写在线规则列表 URL 并触发更新时，扩展才会向该 URL 发起下载请求，且结果仅缓存在本地。
- **临时内存缓存**：标签页子域名与加载异常记录仅保存在浏览器内存中，页面跳转或关闭标签页后自动清理。
