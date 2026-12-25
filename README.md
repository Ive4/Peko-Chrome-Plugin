# Peko Switch 浏览器扩展

面向 Chrome、Edge 等 Chromium 内核浏览器的独立代理切换与自动分流扩展（Manifest V3，类似 Proxy SwitchyOmega），保留极简原生质感浮层弹窗，内置 **Chrome 云同步（`chrome.storage.sync` 分片存储）**。

## 功能概览

- **多代理情景模式**：支持 `直连`、`系统代理`、`自动切换（Auto Switch）`，以及自定义 `HTTP` / `HTTPS` / `SOCKS4` / `SOCKS5` 代理服务器（支持用户名密码认证与忽略列表）和自定义 `PAC` 脚本 / PAC URL。
- **自动切换规则与一键站点分流**：在任意网页点击扩展图标即可按主域名（`*.example.com`）或精确主机一键设置直连、指定代理或拦截，自动生成 PAC 脚本并实时生效；支持通配符与 `IP / CIDR` 规则，以及可选的本地缓存在线规则列表（AutoProxy / GFWList / 纯域名列表）。
- **访问失败提示与本页域名分流**：自动监测当前标签页主文档及子资源连接异常，弹窗内一键为失败域名或第三方子域名切换代理/直连。
- **Chrome 云同步**：使用自动分片机制将情景模式、自动切换规则与外观偏好同步至 `chrome.storage.sync`（规避单 Key 8 KB 限制，支持 100 KB 空间可视化、多设备实时拉取生效、可选是否同步代理认证凭据），同时支持 JSON 导入/导出备份。
- **延续原版极简 UI**：支持网页内 16px 圆角闭合 Shadow DOM 浮层与原生弹窗双模式、浅深色主题、6 组强调色与中英文切换。

## 本地安装

1. 克隆或下载本仓库到本地目录。
2. 打开 Chrome `chrome://extensions/`（或 Edge `edge://extensions/`），开启右上角「开发者模式」。
3. 点击「加载已解压的扩展程序」，选择本项目目录即可。
   - [manifest.json](manifest.json) 中保留了固定公钥，多台设备加载已解压版本也会获得相同扩展 ID（`jgonhmgkjekheeflnnfdkajkahhilfbl`），确保 Chrome 云同步在各设备间正常互通。

## 权限说明

- `proxy`：接管并设置浏览器代理模式（直连、系统代理、固定代理服务器或自动切换 PAC 脚本）。
- `storage`：在 `chrome.storage.local` 缓存配置与规则列表，并通过 `chrome.storage.sync` 跨设备同步你的代理配置与分流规则。
- `tabs`、`webRequest`、`webRequestAuthProvider`、`<all_urls>`：读取当前标签页域名、监测本页子资源及失败域名、为需要认证的 HTTP/HTTPS 代理提供凭据。
- `scripting`：在普通网页按需注入弹窗浮层（`content/overlay.js`）。

## 验证与打包

运行单元测试：

```sh
node --test tests/extension.test.mjs
```

生成 Chrome Web Store 上传包（自动移除 `manifest.json` 中的 `key` 字段并排除测试与文档）：

```sh
node scripts/package-store.mjs
```

隐私政策见 [PRIVACY.md](PRIVACY.md)。
