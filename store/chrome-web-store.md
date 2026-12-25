# Chrome Web Store Submission Pack / 谷歌应用商店上架资料

上传安装包前请先运行打包脚本生成不含 `key` 字段的 `.zip`：

```sh
node scripts/package-store.mjs
```

输出产物：`dist/peko-switch-store-v<version>.zip`

---

## 1. Store Listing / 商店基本信息

- **Extension Name / 扩展名称**
  - `Peko Switch`
- **Category / 分类**
  - `Productivity` / `Developer Tools`
- **Short Description (EN, <= 132 chars)**
  - `Manage Chrome proxy profiles and per-site Auto Switch rules with a clean popover UI and built-in Chrome Sync.` *(109 chars)*
- **Short Description (zh-CN, <= 132 chars)**
  - `极简 Chrome 代理切换与自动分流规则工具，支持多情景模式、一键站点分流与 Chrome 云同步。` *(48 chars)*

---

## 2. Single Purpose & Permission Justifications / 单一用途与权限说明

- **Single Purpose Description**
  - `Manage Chrome proxy profiles and per-site Auto Switch rules, synchronized across devices via Chrome Sync.`
- **`proxy`**
  - `Apply user-selected proxy modes (Direct, System, Fixed Proxy Server, PAC Script, or generated Auto Switch PAC script) in Chrome.`
- **`storage`**
  - `Store user proxy profiles, Auto Switch rules, and UI preferences in chrome.storage.local and sync them across signed-in Chrome devices via chunked chrome.storage.sync.`
- **`tabs`**
  - `Read the active tab's hostname and favicon to show current routing status, and reload the tab when auto-reload is enabled.`
- **`webRequest` + `webRequestAuthProvider` + `<all_urls>`**
  - `Observe request hostnames and network failure flags per tab for page sub-domain switching, and provide user-configured proxy authentication credentials when requested by the user's proxy server.`
- **`scripting`**
  - `Inject the Shadow DOM popover UI overlay on regular web pages when the user clicks the extension toolbar icon.`
- **Remote Code Usage**
  - `No, I am not using remote code.`
