# Peko Companion 浏览器扩展

面向 Chrome、Edge 等 Chromium 内核浏览器的 Peko 配套扩展（Manifest V3）。不接管浏览器 `chrome.proxy` 设置，通过 Native Messaging（`org.peko.browser`）直接与本机 Peko 后台通信，用于在浏览器内查看当前网页的真实代理去向，并动态调整单站点或子资源的分流规则。

## 功能概览

- **当前网站代理诊断**：展示当前标签页域名与主域名、实时连接/历史记录/规则匹配判定（代理 / 直连 / 拦截）、逐跳策略链路与实际出口节点、命中规则及是否命中自定义覆写、PAC 直连绕过提示。
- **动态调整单站点规则**：按主域名（`DOMAIN-SUFFIX`）、精确主机（`DOMAIN`）或 `IP-CIDR` 一键设为默认、直连、拦截或任意 Peko 策略组/节点，自动写入当前活跃订阅的自定义规则并热重载内核，同时清理旧连接与可选自动刷新标签页。
- **本页子域名与连接明细**：观测当前标签页加载的第三方/子资源域名及其请求异常标记，支持针对子域名单独分流与逐条断开活跃连接。
- **策略组与规则管理**：在弹窗内切换全局模式（规则 / 全局 / 直连）、展开选择节点、触发策略组测速，以及管理当前订阅的自定义网站规则。
- **Claude 保护与外观同步**：开启 Claude 保护时保持只读并锁定修改操作；浅深色、6 组强调色与中英文界面自动同步 Peko 设置。

## 本地安装与启用

1. 从 [Peko-Chrome-Plugin Releases](https://github.com/Ive4/Peko-Chrome-Plugin/releases) 下载最新扩展压缩包并解压到本地目录（或直接 `git clone https://github.com/Ive4/Peko-Chrome-Plugin.git`）。
2. 在 Peko 桌面端打开 **设置 → 常规 → 浏览器扩展**，点击 **安装浏览器扩展**（或运行 `peko-cli browser install`）注册 Chrome / Edge Native Messaging 桥接（`org.peko.browser`）。
3. 打开 Chrome `chrome://extensions/`（或 Edge `edge://extensions/`），开启右上角「开发者模式」。
4. 点击左上角「加载已解压的扩展程序」，选择解压或克隆得到的插件目录即可。
   - 本扩展在 [manifest.json](manifest.json) 中固定了公钥，正常加载后的扩展 ID 为 `jgonhmgkjekheeflnnfdkajkahhilfbl`，与 Peko 默认允许的来源一致。
   - 若因自定义修改导致扩展 ID 发生变化，可执行 `peko-cli browser install --extension-id <你的32位扩展ID>`。

常用管理命令：

```sh
peko-cli browser status     # 查看 Native Host 清单与浏览器注册状态
peko-cli browser uninstall  # 清理已注册的清单与注册表项
```

## 权限与边界

- 扩展声明 `tabs`、`nativeMessaging`、`webRequest`、`storage` 与 `<all_urls>`（仅只读观察标签页请求域名及失败状态），**不声明也不修改 `proxy` 权限**，避免与 Peko 的系统代理、TUN 或 PAC 冲突。
- Peko 内核与宿主通信仍严格遵循本机认证控制端点的安全边界，不额外开启公网或本地 HTTP 接口。

## 验证与打包

运行单元测试：

```sh
node --test tests/extension.test.mjs
```

生成用于提交 Chrome Web Store 的压缩包（自动移除 `manifest.json` 中的 `key` 字段并排除测试与文档）：

```sh
node scripts/package-store.mjs
```

商店上架文案、权限说明、审核员备注与隐私政策见 [store/chrome-web-store.md](store/chrome-web-store.md) 与 [PRIVACY.md](PRIVACY.md)。
