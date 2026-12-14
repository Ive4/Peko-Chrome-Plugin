# Chrome Web Store Submission Pack / 谷歌应用商店上架资料

本文件整理了提交 Chrome Web Store 所需的全部表单内容、权限说明、审核备注与素材清单。上传安装包前请先运行打包脚本生成不含 `key` 字段的 `.zip`：

```sh
node scripts/package-store.mjs
```

输出产物：`dist/peko-companion-store-v<version>.zip`

---

## 1. Store Listing / 商店基本信息

- **Extension Name / 扩展名称**
  - `Peko Companion`
- **Category / 分类**
  - `Productivity` / `Developer Tools`
- **Short Description (EN, <= 132 chars)**
  - `Inspect local Peko proxy routing for the active site and switch per-site rules without changing browser proxy settings.` *(122 chars)*
- **Short Description (zh-CN, <= 132 chars)**
  - `查看当前网页的 Peko 本地代理分流去向，一键切换单站点直连/代理/拦截，不接管浏览器代理设置。` *(48 chars)*
- **Detailed Description (EN)**
  ```text
  Peko Companion is the official companion extension for the Peko desktop and CLI proxy client (https://github.com/Ive4/Peko).

  Unlike traditional proxy switchers, Peko Companion never touches chrome.proxy or conflicts with system proxy, TUN, or PAC rules. Instead, it communicates strictly locally with your installed Peko daemon via Chrome Native Messaging (org.peko.browser).

  Key Features:
  - Active-site routing diagnostics: inspect whether the current domain is routed via Proxy, Direct, or Blocked, along with matched rules, outbound node latency, and live traffic stats.
  - One-click per-site switching: switch root domain (DOMAIN-SUFFIX), exact host (DOMAIN), or IP-CIDR between Default, Direct, Proxy, and Block, hot-reloading Peko's custom rules automatically.
  - Sub-domain visibility & failure recovery: inspect third-party domains loaded by the active tab, spot failed requests, and override individual sub-domains or close active connections.
  - Read-only protection & appearance sync: respects Peko's Claude Protection lock and syncs light/dark theme, accent color, and language automatically.

  Requirement:
  This extension requires the Peko desktop or CLI client to be installed locally with the Native Messaging bridge enabled ("Settings -> General -> Browser Extension" or `peko-cli browser install`).
  ```
- **Detailed Description (zh-CN)**
  ```text
  Peko Companion 是 Peko 桌面端与 CLI 客户端的官方配套浏览器扩展（https://github.com/Ive4/Peko）。

  与传统代理切换插件不同，Peko Companion 不会修改浏览器 chrome.proxy 设置，也不会与系统代理、TUN 或 PAC 冲突，而是通过 Chrome Native Messaging（org.peko.browser）仅在本机与 Peko 后台通信。

  主要功能：
  - 当前网站分流诊断：实时查看当前页面命中的规则、出口策略/节点延迟与连接流量统计。
  - 一键切换单站点访问方式：按主域（DOMAIN-SUFFIX）、当前精确域名（DOMAIN）或 IP-CIDR 一键切换默认、直连、代理与拦截，自动热重载自定义规则。
  - 本页子域名与异常恢复：查看当前标签页加载的第三方域名及请求失败标记，支持针对子域名单独分流或断开活跃连接。
  - 只读保护与外观同步：遵循 Peko 保护锁并自动同步深浅色、强调色与中英文界面。

  使用前提：
  需在本机安装 Peko 桌面端或 CLI 并启用本地桥接（桌面端「设置 → 常规 → 浏览器扩展」或运行 `peko-cli browser install`）。
  ```

---

## 2. Single Purpose & Permission Justifications / 单一用途与权限说明

- **Single Purpose Description**
  - `Inspect the active tab's local Peko proxy routing status and manage per-site routing rules in the local Peko client.`
- **`tabs`**
  - `Read the active tab's URL, hostname, favicon, and title when the user opens the popup or switches tabs, and reload the active tab if the user enables auto-reload after changing a site rule.`
- **`nativeMessaging`**
  - `Communicate exclusively with the locally installed Peko native messaging host (org.peko.browser) to query site routing status and apply user-initiated rule updates.`
- **`webRequest` + `host_permissions` (`<all_urls>`)**
  - `Passively observe request hostnames and network failure events (onBeforeRequest / onErrorOccurred) in memory per tab so the popup can list sub-domains loaded by any visited website and surface failed main-frame connections with one-click route recovery. The extension never modifies requests, injects scripts, or reads page content, cookies, or bodies.`
- **`storage`**
  - `Persist user UI preferences locally via chrome.storage.local (auto-reload toggle, theme override, and language override).`
- **Remote Code Usage**
  - `No, I am not using remote code.`

---

## 3. Privacy Practices / 隐私做法问卷

- **Privacy Policy URL**
  - `https://github.com/Ive4/Peko-Chrome-Plugin/blob/main/PRIVACY.md`
- **Data Collection Disclosures**
  - Check **Website content**? **No** (no DOM/body/text is read).
  - Check **Web history**? Disclose only if CWS requires noting that active tab hostnames/requested sub-domain hosts are processed **ephemerally in local memory** to query the local native host, **never** stored permanently or transmitted off-device. Certify all three compliance checkboxes (not sold, not used for unrelated purposes, not used for creditworthiness).

---

## 4. Notes for Reviewer / 审核员备注（直接粘贴到后台 Reviewer Notes）

```text
This extension is a local companion UI for the open-source Peko desktop/CLI proxy client (https://github.com/Ive4/Peko, releases at https://github.com/Ive4/Peko/releases).

1. Companion host requirement:
The extension communicates strictly with the user's local Peko Native Messaging host ("org.peko.browser"). Without Peko installed locally, opening the popup displays an onboarding card explaining how to install the native bridge (`peko-cli browser install`). It does not use any remote APIs or cloud accounts.

2. Why <all_urls> + webRequest are requested:
Users open the extension on any website they visit to inspect which sub-domains failed to load or which route (Proxy / Direct / Block) matched in Peko. The service worker uses non-blocking read-only listeners (`chrome.webRequest.onBeforeRequest` and `onErrorOccurred`) solely to extract hostnames and error names into an in-memory per-tab map cleared when the tab closes or navigates. No `webRequestBlocking`, no `declarativeNetRequest`, no content scripts, and no `chrome.proxy` access are used.

3. Note on extension ID:
When published on Chrome Web Store, we will add the assigned Chrome Web Store extension ID to `allowed_origins` in Peko's native host manifest (`crates/client-runtime/src/platform/browser_host.rs`). During local unpacked testing, testers can run `peko-cli browser install --extension-id <ID>`.
```

---

## 5. 上架前待办清单

- [ ] 运行 `node scripts/package-store.mjs` 生成 `dist/peko-companion-store-v1.0.0.zip`（确认包内不含 `"key"` 与 `tests/`）。
- [ ] 在 Chrome 加载解压后的插件并截取 1–3 张 `1280×800`（或 `640×400`）弹窗截图，以及制作 1 张 `440×280` 小图。
- [ ] 提交 Chrome Web Store 审核拿到正式 32 位扩展 ID 后，将该 ID 补充到主仓库 `Ive4/Peko` 的 `crates/client-runtime/src/platform/browser_host.rs`（与开发 ID 并存），让商店版可直接连上本机 Peko 桥接。
