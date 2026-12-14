# Privacy Policy / 隐私政策

Last updated: 2026-12-15

## English

**Peko Companion** is a local companion extension for the [Peko](https://github.com/Ive4/Peko) desktop/CLI proxy client. It is designed to inspect and manage per-site proxy routing rules strictly on your own device.

### 1. Data Accessed and Why
- **Active tab URL / hostname (`tabs`)**: Used only when inspecting the active tab or updating the toolbar status badge to show how the current site is routed (Proxy, Direct, or Blocked) in your local Peko daemon.
- **Request hostnames & load failures (`webRequest` on `<all_urls>`)**: Observed read-only in memory per tab to list sub-domains loaded by the current page and detect main-frame or sub-resource connection failures. Peko Companion does **not** read page DOM content, cookies, form inputs, headers, or response bodies.
- **Local native bridge (`nativeMessaging`)**: Sends the active tab's hostname and sub-domain list to the locally installed `org.peko.browser` Peko host, and receives routing status or applies user-initiated per-site rule changes on your local device.
- **Extension preferences (`storage`)**: Saves your UI preferences (auto-reload toggle, theme override, language override) locally via `chrome.storage.local`.

### 2. Data Storage and Sharing
- **No remote servers**: Peko Companion does not connect to any external analytics, telemetry, tracking, or third-party servers.
- **Ephemeral memory**: Observed tab hostnames and failure flags live only in browser extension memory and are cleared when the tab navigates or closes.
- **No sale or third-party disclosure**: Zero user data is sold, shared, or transferred outside your local machine.

### 3. Contact
For questions or security reports, open an issue at: https://github.com/Ive4/Peko-Chrome-Plugin/issues

---

## 简体中文

**Peko Companion** 是 [Peko](https://github.com/Ive4/Peko) 桌面端 / CLI 客户端的本地配套浏览器扩展，仅用于在你自己的设备上查看和调整单站点代理分流规则。

### 1. 权限与本地数据处理
- **当前标签页地址与域名（`tabs`）**：仅在打开弹窗或刷新工具栏图标状态时读取当前标签页的主机名，用于向本机 Peko 后台查询该站点的分流判定（代理 / 直连 / 拦截）。
- **请求域名与加载失败状态（`webRequest` + `<all_urls>`）**：仅在内存中只读记录当前标签页请求的域名及主文档/子资源连接失败标记，用于在弹窗内展示「本页域名」列表与访问异常恢复提示。本扩展**不读取**网页正文 DOM、Cookie、表单输入、请求头或响应体内容。
- **本地桥接通信（`nativeMessaging`）**：仅与本机安装的 `org.peko.browser`（Peko CLI 宿主）通信，传递当前域名诊断请求或下发你主动点击的站点分流规则修改。
- **扩展偏好设置（`storage`）**：仅通过 `chrome.storage.local` 在本地保存“切换后自动刷新”“深浅色主题”“界面语言”偏好。

### 2. 数据留存与传输边界
- **不上传任何远程服务器**：扩展不包含任何统计分析、埋点、广告或第三方远程服务请求。
- **临时内存缓存**：标签页子域名与失败记录仅保存在浏览器运行内存中，页面跳转或关闭标签页时立即清理。
- **不出售或共享数据**：不会向任何第三方出售、共享或传输用户数据。

### 3. 联系方式
如有隐私或安全相关问题，请在仓库提交 Issue：https://github.com/Ive4/Peko-Chrome-Plugin/issues
