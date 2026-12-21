# dsh-go 适配（手机端）

目标：在 dsh-go 的 WebView 壳中打开星枢记忆的本地面板，复用 DSH 宿主上的同一套引擎、SQLite 与 HTTP API。
手机端**不重复实现引擎**，工具、命令、门控与权限仍然全部在宿主侧执行。

> 当前状态：`adapter.json` 是**约定式配置**。已通过 Node 侧 HTTP 冒烟（健康检查、面板 HTML、核心 API），
> 但尚未在真实 dsh-go 运行时或手机 WebView 中加载验证；接入时请按 dsh-go 的实际加载契约调整字段。

## 文件

- `adapter.json`：WebView 地址、健康检查、6 个底部页签、离线重试提示与安全约束。
- `cordis.patch.yml`：与桌面端相同的宿主插件配置（dsh-go 若自带 Cordis 宿主，可直接使用）。

## 接入步骤（约定）

1. 在运行 DSH 的宿主上安装并启用 `dsh-memory-xingshu`（桌面 DSH 的插件管理安装本包，或按 dsh-go 的宿主插件加载方式加载）。
2. 确认面板只监听回环地址并在默认端口启动：
   - 地址：`http://127.0.0.1:4399`（若在配置里改了 `ui.port`，替换端口；`ui.host` 只能是 `127.0.0.1` 或 `localhost`）。
   - 健康检查：`GET /api/health`，返回含 `"ok": true`。
3. 让 dsh-go 的 WebView 按 `adapter.json` 打开面板：
   - `webview.url = "http://127.0.0.1:{ui.port}"`；
   - `cleartextAllowedHosts` 允许 `127.0.0.1` / `localhost`（Android WebView 需 `usesCleartextTraffic` 或网络安全配置放行）；
   - 页面使用 hash 路由（`#/starmap`、`#/memories`、`#/review`、`#/almanac`、`#/audit`、`#/settings`），窄屏（≤720px）自动出现底部导航并适配 `env(safe-area-inset-bottom)`。
4. 离线/失败时：健康检查失败或返回非 JSON 时，展示 `offline.hint`，并按 `offline.retryIntervalMs` 重试（可退避到 `maxRetryDelayMs`）。
5. 安全：不要把 URL 改成局域网或公网 IP；面板无鉴权，依赖本机回环隔离，禁止暴露到网络。

## 运行前提与已知限制

- 面板与记忆引擎运行在**宿主**，需要 Node ≥ 22.5（内置 `node:sqlite`），插件零第三方运行时依赖。
- 如果 dsh-go 是独立于 DSH 宿主的进程/设备，它需要能访问宿主的 `127.0.0.1`（同机）或由 dsh-go 提供本地代理/自行加载宿主插件；
  跨设备直接访问宿主回环地址不可行。
- **验证状态**：桌面端已在 DSH 0.3.0-rc.2 的 desktop profile 安装并启用（插件行 active，面板 health/status/首页 200，
  真实会话工具可调用）；Node 单测与 HTTP 冒烟通过。dsh-go / 手机 WebView 仍为约定式配置，尚未真机验证，
  真实接入后建议按上述步骤完成一次端到端回归。
