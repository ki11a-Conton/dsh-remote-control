# 参与开发

面向修改本仓库的开发者：构建、测试、目录结构、实现要点与安全报告。用户部署请从 [README](README.md) 与 [部署总览](docs/README.md) 开始。

## 环境要求

- **Node.js ≥ 22**（运行 `npm test`、打包脚本与宿主包装）。
- **Rust 工具链**（仅从源码构建或跑 Rust 单元测试时需要）：
  - **Windows 10/11 x64**：`x86_64-pc-windows-gnu` 工具链 + MinGW-w64（`x86_64-w64-mingw32-gcc.exe`、`dlltool.exe`，例如 WinLibs）在 `PATH` 中；PowerShell 7（`pwsh`）。
  - **Linux x64**：`x86_64-unknown-linux-gnu`（默认 stable 工具链）+ `gcc` / `cc`；或 `x86_64-unknown-linux-musl` 做静态链接。不需要 PowerShell。
- 首次构建需要联网下载 Cargo 依赖。Windows 也可用 `scripts/install-rust.ps1` 安装 Rust（仍需自行安装 MinGW-w64）；Linux 用 rustup 官方脚本即可。
- `npm install` 安装全部依赖（运行时只需 `qrcode`，测试另需 `ws`）。

## 从源码构建

```powershell
# Windows
npm install
pwsh -NoProfile -File scripts/build.ps1            # release 构建 → bin/dsh-remote-core.exe
pwsh -NoProfile -File scripts/test-rust.ps1        # Rust 单元测试
npm test                                           # Node 集成/冒烟测试
```

```bash
# Linux / macOS
npm install
bash scripts/build.sh                              # release 构建 → bin/dsh-remote-core + bin/dsh-remote-core-<os>-<arch>
bash scripts/test-rust.sh                          # Rust 单元测试
npm test                                           # Node 集成/冒烟测试（隧道用例改用 bash 监督器）
```

- 跨平台 Node 入口：`npm run build:rust`、`npm run test:rust`（Windows 转调 `.ps1`，可用 `DSH_PWSH` 指定 `pwsh`；Linux/macOS 直接调 `cargo`）。
- `scripts/build.ps1` 支持 `-Debug`、`-RustupHome`、`-DlltoolShimDir`（或环境变量 `DSH_RUST_HOME` / `DSH_DLLTOOL_SHIM_DIR`）；`scripts/test-rust.ps1` 接受相同参数。
- 构建产物在 `core/target/`（已忽略）；Cargo 临时文件在仓库根的 `tmp/`（已忽略）；若仓库根存在 `.cargo/` 缓存会优先使用。
- 仓库路径含中文/非 ASCII 时 MinGW `dlltool` 可能失败：优先放在纯 ASCII 路径；无法避免时脚本会改用 `rust-lld` + `scripts/dlltool-shim.mjs` 并重映射路径，此时需同时提供 `-RustupHome <ASCII 的 rustup home>` 与 `-DlltoolShimDir <ASCII 可写目录>`。
- **模块声明顺序（`core/src/main.rs`）：`mod auth;` 必须保持在模块列表最后。** 在 `rust-lld` + `x86_64-pc-windows-gnu` 下，把 `auth` 放到其它模块之前会生成在 `main` 之前就以 `STATUS_ACCESS_VIOLATION` 崩溃的二进制（codegen/链接布局问题，源码逐字节相同，只挪这一行即可）。调整模块顺序或新增模块后，务必重跑 `npm test` 并实际启动一次内核——`cargo test` 构建的是测试 harness，通过不代表二进制能启动。
- **更新预编译内核**：改 Rust 代码后重新构建，并把 `bin/dsh-remote-core.exe`、`bin/dsh-remote-core-linux-x64` 与构建产物一起提交。`scripts/release.mjs` 会校验两个内核在 HEAD 中与磁盘一致、文件格式正确，再生成源码包与 sha256。
- **Rust 核心的环境契约**（由 `relay.js` 设置，正常使用无需手动设置）：`DSH_HOME`、`DSH_REMOTE_UPSTREAM`、`DSH_REMOTE_TICKET_URL`、`DSH_REMOTE_TICKET_SECRET`、`DSH_REMOTE_ADMIN_SECRET`、`DSH_REMOTE_PARENT_PID`、`DSH_REMOTE_DATA_DIR`（可写数据目录回退，内核在其下使用 `.runtime/`）。`DSH_REMOTE_PWSH` 可选，覆盖隧道监督脚本的 `pwsh.exe`。

## 测试

```powershell
npm run test:rust     # Rust 单元测试：config 归一化、secret 哈希、配对页/错误页渲染（含语言协商）、request.rs 的请求分类与转发决策
npm test              # Node 冒烟/集成/面板配置测试（含 config-api、panel-config），使用 bin/ 下的预编译内核
node scripts/check-doc-links.mjs   # 文档相对链接、锚点与围栏配对检查
```

测试不需要真实 DSH profile、不会安装插件，也不会改动 live 配置。Windows 的隧道用例用 `pwsh`（或 `DSH_TEST_PWSH` 指定的 PowerShell）启动 dummy 脚本；Linux/macOS 用 `/bin/bash` 启动可执行 dummy 监督器。

- `test/rust-core.smoke.test.mjs`：Rust 内核 + mock DSH / mock ticket 回调——本地/公网配对页（中英双语与语言协商）、公网拒绝访问码、Chromium `Origin: null` 同源 POST、一次性 token 复用、票据交换与 401 重试、滑动续期、API 代理 Host/Origin 重写、跨站拒绝、WebSocket echo、刷新/撤销设备、端口回退（不改写 `config.port`）、隧道生命周期、状态目录回退。
- `test/config-api.test.mjs`：relay 配置路由/controller/回滚——门禁拒绝（未登录 401/403、Host/Origin/CSRF 403）、409/422、自动重启（仅 restart 字段）、`.rejected-<时间戳>.json` 回滚、legacy 旧内核/旧 relay 501 `unsupported-config-api`；可选真内核用例需 `DSH_RC_REAL_CORE` 指向新内核。
- `test/panel-config.test.mjs`：v2 配置面板——五卡（局域网与访问码合卡）、待应用/冲突/运行失败/空态、更换访问码/诊断弹窗、高级折叠、旧内核降级、i18n 与安全文本渲染。
- `npm test` 已包含 `config-api.test.mjs` 与 `panel-config.test.mjs`（见 `package.json`）。
- `test/wrapper.smoke.test.mjs`：Node 包装器 + 假 DSH 宿主——内核启动、host 状态路由与二维码 SVG、管理页内联脚本在 DOM 就绪后渲染、refresh CSRF 守卫、revoke 校验、dispose 后关闭远程监听。
- `test/wrapper.compat.test.mjs`：分别模拟 DSH 0.2.x 的 `connection.authenticatedUrl()` 与 0.3.x 无 `connection`、仅 `webserver/entry-url` 的宿主；断言路由声明 `auth: 'anonymous'`、两条票据通道都能完成配对→换票→进入应用，并锁定清单里没有 `engines.dsh` / `@deepseek-ai/dsh*` peer 依赖。
- `test/browser-compat.test.mjs`：在 Node VM 中删除旧内核缺失的标准 API、模拟 `URL.hostname` 为空，验证 polyfill 补齐、原生实现不被覆盖、重复加载幂等。
- `test/dirs.test.mjs`：远程目录浏览的路径解析、排序/隐藏项、符号链接、错误码、截断与驱动器根。
- `test/picker-theme.test.mjs`：远程目录选择器的主题契约与行为——DSH 语义令牌与深浅回退、无内联颜色、目录浏览与选择/取消/Escape、加载或失败时禁止提交旧路径、焦点陷阱与归还、单实例与样式只注入一次。

## 目录结构

```text
dsh-remote-control/
├─ relay.js                     Node 宿主薄包装（DSH 集成、ticket 回调、QR、子进程生命周期）
├─ client.js                    设置 → 远程控制 面板（浏览器端，含旧内核预览兼容层）
├─ lib/pages.js                 本机管理页模板（配对页/错误页由 core/src/pages.rs 渲染）
├─ cordis.patch.yml             DSH bundle patch（插入宿主插件）
├─ package.json                 插件与包信息（dsh.bundle / dsh.client）
├─ bin/
│  ├─ dsh-remote-core.exe       预编译 Rust 内核（release，Windows x64）
│  ├─ dsh-remote-core-linux-x64 预编译 Rust 内核（release，Linux x86_64）
│  └─ dsh-remote-core            Linux 通用名（relay.js 也会查找，构建产物）
├─ core/src/
│  ├─ main.rs                   共享类型（App 等）、监听循环、状态文件、启动（`mod auth` 必须最后）
│  ├─ request.rs                请求分类与转发决策（纯函数，含单元测试）
│  ├─ auth.rs                   配对/鉴权/票据/管理 API/请求入口路由
│  ├─ proxy.rs                  HTTP 与 WebSocket 反代、PDF 画布阈值重写
│  ├─ state.rs                  配置/状态持久化、地址发现
│  ├─ config.rs                 配置/状态序列化、归一化、常量
│  ├─ pages.rs                  配对页/错误页渲染
│  └─ tunnel.rs                 隧道监督脚本子进程、进程组/父进程看护
├─ scripts/
│  ├─ build.ps1 / build.sh      本机构建 → bin/
│  ├─ test-rust.ps1 / test-rust.sh  cargo test
│  ├─ build-rust.mjs / run-rust-tests.mjs  跨平台 npm run build:rust / test:rust
│  ├─ rust-env.ps1 / install-rust.ps1 / dlltool-shim.mjs  Windows 工具链与路径处理
│  ├─ check-doc-links.mjs       文档链接/锚点/围栏检查
│  └─ release.mjs               打 tag、生成源码包与 sha256、发布 GitHub Release
├─ examples/
│  ├─ start-tunnel.ps1 / .sh    SSH 反向隧道监督脚本
│  ├─ start-cloudflare-tunnel.ps1 / .sh  Cloudflare Tunnel 监督脚本
│  └─ nginx-dsh-remote.conf     nginx TLS 反代示例
├─ test/
│  ├─ config-api.test.mjs       配置路由/controller/回滚（可选真内核需 DSH_RC_REAL_CORE）
│  ├─ panel-config.test.mjs     v2 配置面板行为/降级/i18n
│  └─ 其它 smoke/compat/theme    见上节
├─ docs/
│  ├─ README.md                 部署总览：选入口、通用安装/配对/安全、AI Agent 规范、快速 FAQ
│  ├─ 01-lan-wifi.md            局域网手册
│  ├─ 02-tailscale-funnel.md    Tailscale Funnel 手册
│  ├─ 03-vps-ssh-nginx.md       自建 VPS + SSH 隧道 + nginx 手册
│  ├─ 04-cloudflare-tunnel.md   Cloudflare Tunnel 手册
│  └─ UPGRADING.md              升级与迁移：兼容承诺、备份/恢复/回退、Agent 升级清单
├─ CONTRIBUTING.md              本文件
├─ README.md                    门面、30 秒上手、配置说明（唯一权威表）、本机管理接口
└─ LICENSE
```

## 实现要点

### DSH 版本兼容性

插件通过 DSH 插件机制加载，面向 DSH 0.2.x / 0.3.x / 0.4.x 插件接口，不绑定具体版本：

- **无版本硬约束**：`package.json` 不写 `engines.dsh`，也不写 `@deepseek-ai/dsh*` peer 依赖。DSH 0.3 / 0.4 的兼容性检查只读这两处，不会因 DSH 版本变化把插件判为不兼容而跳过加载。
- **宿主只强依赖 `webServer`**：`inject = ['webServer']`；`connection`、`logger`、`ctx.on` 在运行时按存在与否懒读取，读不到就降级、不抛异常。
- **票据来源双通道**：优先用旧版 `connection.authenticatedUrl(origin)`（DSH 0.2.x）；不存在时监听 `webserver/entry-url` 事件，从 DSH 发布的入口列表里取带 `token` 的鉴权 URL（DSH 0.3.x / 0.4.x）。
- **路由鉴权自适应**：本机管理路由 `/__remote_control__/{status,admin,refresh,revoke,keep-awake,doctor}` 与目录浏览路由 `/__remote_ui__/dirs` 都显式声明 `auth: 'anonymous'`。DSH 0.3 起未声明默认 `required`（且带 Host/Origin 可信检查），旧版忽略该字段；插件自己在处理器内做门禁（`/__remote_ui__/dirs` 同样要求 `x-dsh-remote-control: 1`，且不在 `/__remote_control__/` 命名空间下）。
- **配置路由**：`/__remote_control__/config`（GET/POST）、`/config/apply`、`/access-code` 声明 `auth: 'required'` 并自检 Host/Origin/CSRF（`x-dsh-remote-control: 1`）；未登录 DSH 返回 401/403，缺少或错误 `x-dsh-remote-control` 或跨站/Host 不符返回 403；冲突 409、校验失败 422，旧内核/旧 relay 404/405 映射 501 `unsupported-config-api`；客户端挂载试 `GET /config` 隐藏编辑并提示更新。
- **客户端清单**：`dsh.client` 声明 `platform: "web"`、`immediately: true`，并显式声明 `external: ["react", "@deepseek-ai/dsh-client-ui-primitives"]`（0.3 用模块表提供；0.2.x 静态表里已有 `react`，多余声明会被忽略）。设置面板用 `slots.inject`/`register`，标签用函数型 thunk，两版均支持；`Button` / `Modal` / `Tag` / `StateDot` 取不到时 `client.js` 退回内置轻量按钮、弹窗、标签与圆点样式，面板仍可打开。
- **失败不拖垮 DSH**：插件启动失败只记录到 `coreError` / `/status`，不会让 DSH 启动失败；设置面板与 `/status` 仍可打开查看原因。
- **边界**：若未来 DSH 彻底移除 `webServer` 或公开的 `register` 形式，宿主侧需跟进更新；除此之外的 DSH 小版本更新不应导致插件拒绝加载。

### 旧浏览器内核的预览兼容

部分移动设备内置浏览器内核较旧（如部分华为设备的 ArkWeb）：DSH 网页端能打开，但工作区文件的文本与 PDF 预览失败——一类是缺少 PDF 预览所需的新标准内置 API（`Map/WeakMap.getOrInsert*`、`Math.sumPrecise`、`RegExp.escape`、`Promise.try`、`Uint8Array` 的 base64/hex 编解码方法等），另一类是 `dsh-resource:` 这类非特殊 scheme 解析不出 `hostname`。

`client.js` 带一层**特性探测式兼容层**，不改 DSH 宿主、不注入网页脚本：

- 只在检测到某个标准 API 缺失时安装，已存在的原生实现一个都不覆盖；现代浏览器加载后无行为变化。
- 仅当 `dsh-resource:` 的 `hostname` 为空时才修正该 getter，其它 URL（`https:`、自定义 scheme、相对地址等）保持原生行为。
- PDF 在独立 module Worker 中渲染，主线程补丁进不去；仅当确实缺少上述 API 时，才包装 `blob:` + `{ type: 'module' }` 的 PDF Worker，把同一份兼容代码前置到 worker 源码。其它 Worker（classic worker、文件上传/表格等）不处理。
- polyfill 按标准语义实现的小型版本（`client.js` 顶部的 `installDshRemoteControlBrowserCompat`），内核升级后自动退回原生实现，无需移除。真机 ArkWeb 上的最终效果仍建议在对应设备上点一次文本与 PDF 预览确认。

### 配对、Cookie 与状态回退

- **配对 token**：高熵随机值，一次有效（长度与默认有效期见 [README → 配置说明](README.md#配置说明) 的契约常量）；链接使用 `/pair#t=<token>` fragment，浏览器不会把 fragment 发给服务器；配对页 JS 读取后以 POST 提交，因此不落入反代访问日志或 Referer。旧式 `?t=` 仍兼容，但会进入访问日志，不建议分享。
- **同源检查**：代理拒绝 `Origin` 与当前 Host 不一致、或 `Sec-Fetch-Site: cross-site` 的请求，WebSocket 同样检查。Chromium 在 no-referrer 页面做同源表单 POST 会发送 `Origin: null`，仅在 `Sec-Fetch-Site: same-origin` 时放行；兼容 WebKit 在 no-referrer 表单下缺少 Sec-Fetch 元数据的配对；从聊天 App/扫码器跳入站点时不被误判为跨站。DSH 会话 Cookie（`dsh-auth-*`）的 `SameSite=Strict` 在换票重定向时会被改写为 `SameSite=Lax`，避免循环。
- **设备 Cookie**：`dsh_rc_device`（HttpOnly、SameSite=Lax，默认有效期见 [README → 配置说明](README.md#配置说明) 的契约常量，期间活跃使用滑动续期）；服务端只保存设备 secret 的 SHA-256 哈希；移除设备后立即拒绝其 Cookie。
- **状态与配置回退**：`remote-control-state.json` 正常情况下写入 `%USERPROFILE%\.dsh` 或 `$DSH_HOME`。若该目录对内核不可写（例如 DSH 以受限令牌启动插件子进程），内核改用 `DSH_REMOTE_DATA_DIR/.runtime/`（即插件目录 `.runtime/`），仍不可写则回退系统临时目录 `dsh-remote-control`；下次启动时合并主目录与回退目录两处状态，避免"刚配对好、重启后又失效"。配置同理但在回退目录使用独立可写副本：`config_store::resolve_effective_config_path` 在 home 有有效 `remote-control-config.json` 时把它按字节复制为 `.runtime/remote-control-config.json` 并改用该副本（home 原文件不动，之后以副本为准）；home 无配置时直接在回退目录创建；home 配置无效时不复制，仍在只读 home 上进入安全模式。实际路径以状态接口 `statePath` 与 `configPath` 为准。

### PDF 画布预算与前端依赖

- DSH 的 PDF 预览把每页画布上限写死为 `16,777,216` 像素（早期 iOS WebKit 的 canvas 上限）；3x 屏幕上放大到约 `145%` 以上就会按该上限渲染再被拉伸而发糊。`client.js` 与 `proxy.rs` 配合：代理把预览 chunk 里的这一个阈值改成读取全局量，`installPdfCanvasBudget` 按浏览器真实画布上限设置——iOS 18+ 为 `8192×8192 = 67,108,864` 像素、更老的 iOS 保持原上限，其它引擎为 `67,108,864`、单边上限 `8192`；原常量保留作为回退。
- **无新增前端依赖**：不引入前端 npm 包；设置面板复用 DSH 宿主组件（见上）并在缺失时退回内置样式；配对页、管理页是内联 JS/CSS；二维码在本地用 `qrcode` 生成；页面不加载外部 CDN；插件无遥测，除你自己配置的隧道外不发起外部网络请求。

### 隧道监督脚本契约

- 插件只按 `-ParentPid <内核 PID>` 调用脚本（Windows：`pwsh -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File <script> -ParentPid <pid>`；Linux：脚本作为可执行文件带 `-ParentPid` 参数启动）。其它参数（如 `-ConfigPath`）仅手动运行脚本时可用；要改默认行为就编辑复制后的脚本。
- 契约：接收 `-ParentPid`、常驻、自行重连；Windows 用 PowerShell 7（`#requires -Version 7.0`），Linux 用 bash。父进程看护与进程树回收由示例脚本与内核（Windows `taskkill /T /F`、Unix 进程组信号）共同完成；不限于 SSH，任何遵守契约的监督脚本都可以填进 `tunnelScript` / `tunnels`。
- 端口契约：内核 spawn 脚本时注入 `DSH_REMOTE_EFFECTIVE_PORT` 与 `DSH_REMOTE_CONFIG_PATH`；`examples/start-tunnel.ps1` / `.sh` 已优先读它们（旧轮询 `config.port` 仅 fallback）；端口回退不改写 `config.port`，旧复制脚本需更新或固定空闲端口（见 `docs/UPGRADING.md`）。
- 示例脚本日志写在**脚本同目录**的 `logs/`；Linux 上该目录必须对运行 DSH 的用户可写，否则脚本可能每 5 秒重试而子进程未启动。
- 状态里的 `tunnel.active` / `tunnels[].active` 只表示监督脚本进程存活，不代表 SSH/cloudflared 已连通。

## 文档维护

- 事实源分工：配置字段与契约常量只在 README「配置说明」；通用安装/配对/安全/反代/Agent 规范与生效规则只在 `docs/README.md`（§4.1）；升级/兼容/备份恢复/回退与 Agent 升级清单只在 `docs/UPGRADING.md`；各入口命令与排障只在 01~04；开发内容只在本文件。改一处事实时先找它的唯一落点。
- 文档不写动态事实：插件版本以 `package.json` / Release 为准；不写测试用例计数、本机验证环境、上游 Node 精确范围、第三方服务限额或作者本机路径；示例只用 RFC 保留地址/域名（`example.com`、`203.0.113.10`、`192.168.1.50` 等）与占位符。
- 改完运行 `node scripts/check-doc-links.mjs`（检查 `README.md`、`docs/` 各手册与 `CONTRIBUTING.md` 的相对链接、锚点和代码围栏）；文本统一 UTF-8 无 BOM、LF 换行。
- 发布说明用现有 `node scripts/release.mjs <version> --notes <file> --dry-run`：2–3 句升级提示 + `https://github.com/ki11a-Conton/dsh-remote-control/blob/<tag>/docs/UPGRADING.md` 绝对链接；不改 `scripts/release.mjs`。

## 依赖、供应链与安全报告

- Rust 依赖锁定在 `core/Cargo.lock`；Node 运行时依赖只有 `qrcode`（`ws` 仅测试用）。克隆后建议检查 `npm audit` 与 `cargo audit`。
- 发现安全问题请通过仓库的 GitHub Security Advisory 私下报告，不要直接公开利用细节。
- 不要把真实的 `remote-control-config.json`、`remote-control-state.json`、`remote-control-url.txt`、`.runtime/`、Cloudflare 凭据或 SSH 私钥放进仓库。`.gitignore` 已排除运行时 JSON、`.runtime/` 与常见私钥/证书后缀（`*.pem`、`*.key`、`.id_rsa`、`.id_ed25519`）；Cloudflare 的 `~/.cloudflared/<UUID>.json` 等位于用户目录，不在仓库内。
