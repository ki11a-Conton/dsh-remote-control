# dsh-remote-control

用手机浏览器远程使用 **DSH Desktop**：在你的 Windows 电脑上运行一个 Rust 反向代理（`dsh-remote-core.exe`），把 DSH 网页端原样带到手机浏览器。手机扫二维码或打开一次性配对链接后，就能看会话、发消息、点审批、看终端输出——**电脑自己就是服务器**。插件自身不使用任何云中继、不需要账号；跨网络时只经过你自己配置的入口（如 Tailscale Funnel 或自建 VPS）。

> English: A self-hosted mobile web remote for DSH Desktop. A Rust core reverse-proxies the DSH web UI over HTTP and WebSocket, with pairing tokens, device cookies and an optional SSH tunnel supervisor; your phone browser is the only client. No cloud relay or account required. The documentation below is in Chinese.

> **第一次安装、或者装好却不知道怎么连手机？** 直接看 **[四种入口详细部署手册（docs/README.md）](docs/README.md)**：
> - [局域网（同一 Wi-Fi / 同一路由器，最简单，先配这个）](docs/01-lan-wifi.md)
> - [Tailscale Funnel（免服务器的外出入口，朋友说的“t 什么鬼”就是它）](docs/02-tailscale-funnel.md)
> - [自建 VPS + SSH 反向隧道 + nginx（完全自控）](docs/03-vps-ssh-nginx.md)
> - [Cloudflare Tunnel（有域名时的固定 HTTPS 入口）](docs/04-cloudflare-tunnel.md)
>
> 每本手册都包含从零开始的步骤、手机配对、验证、排查，以及**给 AI Agent 的执行清单**；把链接丢给另一个 Agent 也能照着部署。

- 当前版本：`3.4.1`（Rust 内核版；包名沿用 `dsh-plugin-phone-remote`）。发布版本见 [GitHub Releases](https://github.com/ki11a-Conton/dsh-remote-control/releases)，每个 Release 都标明 **Windows x64** 与 **Linux x64** 两个平台的预编译内核及 sha256。
- **下载与平台**：从 Releases 下载对应版本的源码包（`dsh-remote-control-v<版本>.zip` / `.tar.gz`），里面**同时包含两个平台**的内核，解压后按[安装](#安装)操作即可——`relay.js` 会按运行平台自动选用 `bin/dsh-remote-core.exe`（Windows x64）或 `bin/dsh-remote-core-linux-x64`（Linux x64，glibc ≥ 2.31），不需要单独下载二进制。其它 CPU 架构（arm64、musl 等）暂无预编译内核，需[从源码构建](#从源码构建)。
- 适用平台：**Windows 10/11 x64**、**Linux x64（glibc ≥ 2.31）**。macOS 与其它架构未提供预编译内核、未正式测试；手机端只需要现代浏览器，不需要装 App。
- DSH 兼容：不绑定 DSH 版本（实测 DSH `0.2.2-rc.1` 与 `0.3.0-rc.3`），见[DSH 版本兼容性](#dsh-版本兼容性)
- 许可证：[MIT](LICENSE)

## 目录

- [四种入口详细部署手册（docs/）](docs/README.md)
- [功能特性](#功能特性)
- [工作原理](#工作原理)
- [环境要求](#环境要求)
- [DSH 版本兼容性](#dsh-版本兼容性)
- [安装](#安装)
- [第一次使用](#第一次使用)
- [公网访问](#公网访问)
- [配置说明](#配置说明)
- [本机管理接口与状态文件](#本机管理接口与状态文件)
- [安全模型](#安全模型)
- [可选：SSH 隧道监督脚本](#可选ssh-隧道监督脚本)
- [从源码构建](#从源码构建)
- [测试](#测试)
- [常见问题排查](#常见问题排查)
- [已知限制](#已知限制)
- [目录结构](#目录结构)

## 功能特性

- **手机 = DSH 网页端**：不是屏幕串流，不是简化版页面，也不是自绘 App；手机浏览器拿到的就是 DSH Desktop 的网页端（`@deepseek-ai/dsh-web-app`），能力与电脑网页端一致。
- **自托管、无云中继**：应用、配对、鉴权、代理都在电脑本地完成；跨网络时使用你自己的 HTTPS 入口（Tailscale Funnel 或自建 VPS + SSH 反向隧道 + nginx 等）。
- **双入口**：同一局域网（通常同一 Wi-Fi）用局域网入口（访问码或扫码）；跨网络用公网 HTTPS 入口（默认只接受一次性二维码/链接）。
- **安全配对层**：32 字节随机 token、一次有效、默认 30 分钟过期；token 放在 URL `#t=` fragment 中，不进入反向代理访问日志；设备 Cookie 默认 30 天且活跃时滑动续期。兼容 iOS Safari/Chrome（WebKit）在 no-referrer 表单下发送 `Origin: null`、缺少 Sec-Fetch 元数据的配对方式；从聊天 App/扫码器跳转进入站点时不会被误判为跨站攻击，DSH 会话 Cookie 会从 `SameSite=Strict` 放宽为 `SameSite=Lax`，避免换票重定向循环。
- **状态持久化兜底**：`remote-control-state.json` 正常情况下写入 `%USERPROFILE%\.dsh`（或 `$DSH_HOME`）。如果该目录对内核进程不可写（例如 DSH 以受限令牌启动插件子进程），内核会自动改用插件目录下的 `.runtime/` 保存状态与配对设备，并在下次启动时合并两处状态，避免“刚配对好、重启后又失效”。
- **公网默认禁用访问码**：公网入口只能通过一次性二维码/链接配对，避免 6 位访问码在公网被暴力尝试（可按需开启 `allowPublicAccessCode`）。
- **完整 HTTP + WebSocket 反代**：支持 DSH 网页端、SSE/流式响应、大请求体（最高 128 MiB）、跨站请求防护（含 Chromium 的 `Origin: null` 同源场景）。
- **手机端添加工作区**：DSH 桌面端的「添加工作区…」走的是电脑本机的系统文件夹对话框，手机无法操作。经本插件访问的手机页面会改用插件自带的手机端文件夹浏览器（列电脑上的目录、可输入路径跳转、可切换盘符），选定目录后交给 DSH 自己的 `workspace.create({ path })` 创建工作区。电脑本机打开 DSH 时仍用原来的系统原生对话框，行为不变。
- **手机端 PDF 放大不糊**：DSH 的 PDF 预览把每页画布上限写死为 16,777,216 像素（早期 iOS WebKit 的 canvas 上限）。3x 屏幕上把 PDF 放大到约 145% 以上时，画布只能按这个上限渲染再被拉伸，于是发糊。插件在手机侧按浏览器的真实画布上限渲染（iOS 18+ 为 8192×8192 = 67,108,864；更老的 iOS 保持原上限），放大查看 PDF 清晰度与屏幕一致。
- **自动票据交换**：DSH 的启动票据只在本机由内核使用；手机端 Cookie 缺失或失效时，页面导航会自动换票重试，不会卡在 401。票据来源同时兼容 DSH 0.2.x 的 `connection.authenticatedUrl()` 与 0.3.x 的 `webserver/entry-url` 事件。
- **跨 DSH 版本兼容**：插件不声明 `engines.dsh` 版本范围，也不写 `@deepseek-ai/dsh*` peer 依赖；宿主侧只硬依赖 `webServer`，其余 DSH 服务全部懒查找、缺失即降级。DSH 新增默认鉴权、改名或移除旧服务时，插件仍能加载而不会把整次启动拖垮。
- **设备管理**：设置面板 / 管理页可查看已配对设备、刷新二维码、按设备撤销；设置面板里点「移除」会先弹出宿主风格的确认框（显示设备名与配对信息），确认后立即生效。
- **中英文界面**：设置面板文案（含核心返回的默认入口名）随 DSH 界面语言实时切换，中英文各一套完整字典；管理页与手机配对页仍只有中文。
- **可选隧道生命周期管理**：配置 `tunnelScript` 后，Rust 内核启动时拉起隧道监督脚本，DSH/插件退出时杀掉整个进程树；脚本带父进程看护，DSH 异常退出时隧道也会在数秒内关闭。另可用 `tunnels` 同时托管多条独立通道（例如香港 SSH 隧道 + Cloudflare Tunnel），每条独立重启、统一回收。附 [SSH 反向隧道示例](examples/start-tunnel.ps1)、[Cloudflare Tunnel 监督脚本](examples/start-cloudflare-tunnel.ps1) 与 [nginx 配置示例](examples/nginx-dsh-remote.conf)。
- **无新增前端依赖**：不引入任何前端 npm 包。设置面板直接复用 DSH 宿主自带的组件（`Button`、`Modal`、`Tag`、`StateDot`，经 `dsh.client.external` 声明；宿主不提供时自动退回内置的轻量按钮/标签/圆点/弹窗样式），配对页、管理页仍是内联 JS/CSS；二维码在本地用 `qrcode` 生成；页面不加载外部 CDN。
- **无遥测**：插件不向任何服务器上报数据；除了你自己配置的隧道，不发起外部网络请求。

## 工作原理

```
 手机浏览器（同一局域网 / 公网 HTTPS 入口）
        │
        ▼
 反向代理 / 隧道（你自己提供）
   · 局域网：直接访问 http://<电脑 IP>:18765
   · 公网：Tailscale Funnel，或 VPS nginx + SSH 反向隧道，或其它 HTTPS 反代
        │
        ▼
 ┌──────────────────────────── 你的 Windows 电脑 ────────────────────────────┐
 │  Rust 内核 dsh-remote-core.exe（由插件拉起，监听 18765）                    │
 │   · LAN / 隧道 HTTP + WebSocket 反向代理（可同时监听多个地址）              │
 │   · 配对页、设备 Cookie、访问码、限速、公网访问策略                         │
 │   · DSH 启动票据交换、401 重试、滑动 Cookie 续期                            │
 │   · 管理 API（仅回环 + 随机 secret）                                        │
 │   · 可选隧道监督脚本的子进程生命周期                                        │
 │                    │ 本机回环 HTTP / WS                                   │
 │                    ▼                                                       │
 │  DSH Desktop 网页服务（端口每次启动自动探测）                              │
 │                    ▲                                                       │
 │  Node 薄包装 relay.js（DSH 宿主插件）                                       │
 │   · 注册本机路由 /__remote_control__/{status,admin,refresh,revoke}          │
 │   · 通过带 secret 的回环 HTTP 向内核提供已鉴权入口 URL                     │
 │     （0.2.x: connection.authenticatedUrl；0.3.x: webserver/entry-url）      │
 │   · 用 qrcode 给状态里的入口地址补二维码 SVG                                │
 └────────────────────────────────────────────────────────────────────────────┘
```

- **电脑端**：Rust 内核负责所有网络、配对、鉴权与代理逻辑；`relay.js` 只是 DSH 宿主插件的外壳，负责把 DSH 网页端口与启动票据安全地交给内核，并注册设置面板使用的本机接口。
- **手机端**：成功后直接操作 DSH 网页端。所有权限与电脑网页端相同，请只在自己的可信设备上配对。
- **配对流程**：未配对访问 → 配对页（局域网可输入访问码；公网只接受一次性 token）→ 配对成功 → 颁发设备 Cookie（`dsh_rc_device`）→ 进入 DSH 网页端。首次进入时内核用启动票据换取 DSH 自己的网页 Cookie，手机端不会看到任何 DSH 票据。

## DSH 版本兼容性

本插件不绑定某一个 DSH 版本，也不因 DSH 升级到新接口而直接报错拒绝加载。实测通过：DSH `0.2.2-rc.1`（桌面当前版本系）与 `0.3.0-rc.3`。核心做法：

- **无版本硬约束**：`package.json` 不写 `engines.dsh`，也不写任何 `@deepseek-ai/dsh*` peer 依赖。DSH 0.3 的插件兼容性检查只读这两处，因此不会因 DSH 版本变化把插件判为不兼容而跳过。
- **宿主只强依赖 `webServer`**：`inject = ['webServer']`。其他服务（`connection`、`logger`、`ctx.on` 等）都在运行时按存在与否懒读取；读不到就降级，不抛异常。
- **票据来源双通道**：优先用旧版 `connection.authenticatedUrl(origin)`（DSH 0.2.x）；新版本不存在该方法时，监听 `webserver/entry-url` 事件，从 DSH 自己发布的入口列表里取带 `token` 的鉴权 URL（DSH 0.3.x）。
- **路由鉴权自适应**：本机管理路由 `/__remote_control__/{status,admin,refresh,revoke}` 显式声明 `auth: 'anonymous'`。DSH 0.3 起未声明时默认 `required`（且带 Host/Origin 可信检查），旧版忽略该字段。
- **客户端清单**：`dsh.client` 声明 `platform: "web"`、`immediately: true`，并显式声明依赖 `external: ["react", "@deepseek-ai/dsh-client-ui-primitives"]`（0.3 用模块表提供；0.2.x 静态表里已有 `react`，多余声明会被忽略）。设置面板用 `slots.inject`/`register`，标签用函数型 thunk，两版均支持；`Button` / `Modal` / `Tag` / `StateDot` 取不到时 `client.js` 会退回内置的轻量按钮、弹窗、标签与圆点样式，面板仍可正常打开。
- **失败不拖垮 DSH**：插件内部的启动失败只记录到 `coreError`/`/status`，不会让 DSH 启动失败；设置面板与 `/status` 仍可打开查看原因。

> 如果未来 DSH 彻底移除 `webServer` 或公开的 `register` 形式，本插件的宿主侧就需要更新（属于 DSH 破坏性变更）；除此之外，DSH 小版本/次版本更新不应再让插件直接报错或拒绝加载。

### 旧手机内核的预览兼容

部分手机的内置浏览器内核较旧（如部分华为设备的 ArkWeb）。DSH 网页端本身能打开，但「工作区文件」里的文本与 PDF 预览会失败：一类是旧内核缺少 PDF 预览所需的新标准内置 API（`Map/WeakMap.getOrInsert*`、`Math.sumPrecise`、`RegExp.escape`、`Promise.try`、`Uint8Array` 的 base64/hex 编解码方法等），另一类是 `dsh-resource:` 这类非特殊 scheme 解析不出 `hostname`。

插件在自己的客户端脚本 `client.js` 里带了一层**特性探测式兼容层**，不改 DSH 宿主、不向网页注入脚本：

- 只有检测到某个标准 API 缺失时才安装它，已存在的原生实现一个都不覆盖；现代浏览器加载后没有任何行为变化。
- 仅当内核解析 `dsh-resource:` 的 `hostname` 为空时才修正该 getter，其他 URL（`https:`、自定义 scheme、相对地址等）保持原生行为。
- PDF 在独立的 module Worker 里渲染，主线程的补丁进不去；因此仅当确实缺少上述 API 时，才对 `blob:` + `{ type: 'module' }` 的 PDF Worker 做一层包装，把同一份兼容代码前置到 worker 源码里。其他 Worker（如 classic worker、文件上传/表格等）不处理。
- 兼容代码都是按标准语义实现的小型 polyfill（`client.js` 顶部的 `installDshPhoneRemoteBrowserCompat`），内核升级后自动退回原生实现，无需移除。

相关测试在 `test/browser-compat.test.mjs`（Node VM 中删除这些 API 并模拟 `URL.hostname` 为空，验证补齐、保持原生实现不变、重复加载幂等），可随 `npm test` 一起跑。真机 ArkWeb 上的最终效果仍建议在对应手机上点一次文本与 PDF 预览确认。

## 环境要求

**必需**

- Windows 10 / 11（x64）或 Linux（x64，glibc ≥ 2.31 的常见发行版）。仓库随附这两个平台的预编译内核；**没有** musl 静态构建，Alpine 等 musl 系发行版请[从源码构建](#从源码构建)。macOS 未正式测试，但同属 Unix 路径，理论可用，同样需要自行构建。
- DSH（带插件管理器和网页端）。插件通过 DSH 插件机制加载，硬依赖只有 `webServer` 服务；见下节兼容性说明。
- Node.js ≥ 22（Windows 用 DSH Desktop 自带即可；Linux 用 `dsh` CLI 运行需要 Node 24.22.3+，并安装 pnpm / corepack）。
- DSH 正在运行——插件不是系统服务，DSH 关闭后手机入口也随之停止（若配置了隧道监督脚本，隧道也会一起关闭）。Linux 上可直接用 `dsh web --no-open --host 127.0.0.1 --port <端口>` 运行（无需桌面环境或 GUI）。
- 手机与电脑在同一局域网（通常同一 Wi-Fi；局域网使用）；跨网络需要自备公网入口，见[公网访问](#公网访问)。

**正常使用不需要**

- 不需要安装 Rust 工具链：仓库已包含预编译的 `bin/dsh-remote-core.exe`（Windows）与 `bin/dsh-remote-core-linux-x64`（Linux，glibc）。
- 不需要手机安装任何 App；不需要 Tailscale 账号（除非你用 Funnel 方案）；不需要公网 IP（用 Tailscale 或自建 VPS 均可）。

## 安装

> 本仓库尚未发布到 npm，请从 GitHub 克隆后按本地插件安装。仓库包名是 `dsh-plugin-phone-remote`；如果之前装过同名旧版（Node 版或其它来源），请先移除，二者不能同时启用。

### 1. 获取代码

**方式一（推荐）：从 Releases 下载源码包。** 打开 [Releases](https://github.com/ki11a-Conton/dsh-remote-control/releases)，选最新版本，下载 `dsh-remote-control-v<版本>.zip`（Windows）或 `.tar.gz`（Linux），解压到固定目录。Release 说明里列出了该版本 **Windows x64** 与 **Linux x64** 内核各自的 sha256，可用于校验。

**方式二：git clone（获取最新开发版）。**

```powershell
git clone https://github.com/ki11a-Conton/dsh-remote-control.git
cd dsh-remote-control
```

建议放在固定目录（例如 `C:\src\dsh-remote-control` 或 `D:\apps\dsh-remote-control`），安装后不要移动或删除目录：DSH 插件以本地链接方式引用它。

**Linux（DSH CLI）**：先安装 DSH 并准备 profile（`npx`/`npm i -g @deepseek-ai/dsh`，Node 24.22.3+、pnpm），然后：

```bash
# 1) 准备一个 web profile 的 DSH 主页目录（首次启动会自动创建 profiles/web）
dsh web --help    # 确认版本；0.3.x 需要 Node ^24.22.3 || >=26.13.1
# 2) 用 DSH 自带的插件命令安装本仓库（等价于 Windows 的 plugin_manager install_bundle）
dsh plugin --profile web add /path/to/dsh-remote-control
# 3) 启动（只需回环监听，公网由 Cloudflare Tunnel / 反向代理接入）
DSH_HOME="$HOME/.dsh" dsh web --no-open --host 127.0.0.1 --port 3994
```

Linux 上也可以直接手工编辑 `$DSH_HOME/profiles/web/package.json` 的 `dsh.profile.bundles` 加入 `dsh-plugin-phone-remote`，并让 `node_modules` 链接到本仓库。首次启动后访问 `http://127.0.0.1:<端口>/__remote_control__/admin` 或设置页面即可看到面板。

### 2. 安装运行时依赖

```powershell
npm install --omit=dev
```

运行时只需要 `qrcode`。运行测试还需要 `ws`（见[测试](#测试)），可以 `npm install` 安装全部依赖。

### 3. 把插件装进 DSH

任选其一：

- **图形界面**：打开 DSH Desktop → 设置 → 插件 → 安装本地包 / 从本地目录安装（不同版本措辞略有差异），选择**本仓库根目录**（包含 `package.json` 的那一层）。
- **让 DSH 的 Agent 安装**：在 DSH 里让 Agent 调用：
  ```text
  plugin_manager install_bundle target=<本仓库的绝对路径>
  ```

注意：

- 安装的是仓库根目录，不是 `core/`，也不是 `bin/`。
- 如果插件页里已有同名 `dsh-plugin-phone-remote`，先移除，再安装本仓库。
- 安装完成后，**完全退出并重启 DSH Desktop**（即使宿主支持热重载，也建议重启一次以确保 Rust 内核重新拉起）。

### 4. 允许局域网入站（仅局域网使用需要）

Windows 防火墙首次可能会弹窗，选择允许**专用网络**入站 TCP 18765；若没有弹窗，手动添加入站规则（TCP 18765，专用网络）。如果只用公网隧道，电脑不需要开放任何入站端口（SSH / Tailscale 都是电脑主动外连）。

### 5. 打开设置面板

DSH Desktop → 设置 → 远程控制。应能看到二维码、手机入口、访问码和已配对设备。

- 如果看不到这个设置项：确认插件已启用，并完全重启 DSH Desktop；若仍没有，检查 DSH 日志里 `dsh-plugin-phone-remote` 的加载错误。
- 首次启动会自动生成 `%USERPROFILE%\.dsh\remote-control-config.json` 与 `remote-control-state.json`，并随机生成 6 位访问码。
- 默认按 `bind: ["auto"]` 发现并监听本机私有 IPv4 地址（同时绑定回环地址），端口 `18765`；端口被占用时会自动换一个空闲端口并写回配置。

## 第一次使用

> 第一次使用/帮别人部署，建议直接看分入口的详细手册：[局域网](docs/01-lan-wifi.md) ｜ [Tailscale Funnel](docs/02-tailscale-funnel.md) ｜ [自建服务器](docs/03-vps-ssh-nginx.md) ｜ [Cloudflare Tunnel](docs/04-cloudflare-tunnel.md)。下面是简要版。

### 方式 A：同一局域网（通常同一 Wi-Fi；最简单）

1. 确认手机与电脑连接同一个 Wi-Fi。
2. 手机浏览器打开 `http://<电脑局域网 IP>:18765`（设置面板的「局域网」入口会显示实际地址），或直接扫设置面板里的「局域网」二维码。
3. 若打开的是首页，会看到配对页：输入设置面板显示的 6 位访问码；或点二维码/一次性链接自动配对。
4. 配对成功后自动进入 DSH 网页端。之后手机浏览器保存设备 Cookie，默认 30 天内无需再次输入访问码（活跃使用会滑动续期）。

### 方式 B：公网入口（电脑不在身边时）

1. 先按[公网访问](#公网访问)配好一条 HTTPS 入口，并把 URL 填进 `publicBaseUrls`。
2. 重启 DSH 后，设置面板会出现「外网入口」二维码/一次性链接。
3. 用手机相机或浏览器扫码；或把完整的一次性链接发到手机浏览器打开（链接形如 `https://<入口>/__remote_control__/pair#t=<token>`，注意 `#t=` 后面整段都要保留，聊天软件若吞掉 fragment 请改用二维码）。
4. 公网入口默认**不接受访问码**，只接受一次性二维码/链接；token 配对成功后立即轮换，旧链接失效。

### 配对后的使用要点

- 配对成功后，手机浏览器的地址就是普通 DSH 网页地址；从侧边栏选工作区/会话即可。
- 多个手机可分别配对，面板里会列出每台设备（浏览器标识 + 时间）；点「移除」并在确认框中确认后，该设备下一次请求即被拒绝，需要重新配对。
- **每个入口（每个主机名）使用独立的 Cookie**：手机用 `http://192.168.x.x:18765` 配对后，换成 `https://remote.example.com` 不会自动登录，需要在对应入口重新配对一次；换域名或换 IP 后旧 Cookie 不再适用。**Cookie 不按端口隔离**：仅更换端口时通常不需要重新配对（更新书签和防火墙即可，前提是设备未被移除、Cookie 未被清）。
- 想让某台手机失效：在设置面板移除对应设备即可（服务端只保存设备 secret 的哈希，不需要改访问码）。

## 公网访问

**详细手把手教程：** [Tailscale Funnel](docs/02-tailscale-funnel.md) ｜ [自建 VPS + SSH 反向隧道 + nginx](docs/03-vps-ssh-nginx.md) ｜ [Cloudflare Tunnel](docs/04-cloudflare-tunnel.md) ｜ [局域网](docs/01-lan-wifi.md)

插件本身**不提供公网中继，也不做 NAT 穿透**：公网入口是你自己掌控的 HTTPS 反向代理 / 隧道，只要能把请求转发到电脑的 `127.0.0.1:18765`（或你配置的端口），并支持 WebSocket 与流式响应即可。推荐把公网 HTTPS 入口的 origin 加到 `publicBaseUrls`：这样它才会显示二维码，并按公网规则限制访问码。

**你的 VPS 可以是你自己的任意服务器。** 本插件不假设服务器的所在地区、云厂商、操作系统、域名或端口，也不包含任何具体服务器的地址或配置。下面的 `remote.example.com`、`my-vps`、端口 `18766` 等都是**占位示例**：换成你自己的域名、SSH 别名和端口即可，无论 VPS 在哪个地区、用哪家服务商，配置方式完全相同。唯一要求是：该 HTTPS 入口能访问到你的反向代理，并支持 WebSocket 和流式响应。

> **不要把 18765 以明文 HTTP 直接映射到公网。** 请使用 HTTPS 终止（Tailscale Funnel 或 nginx/Caddy 等）。公网 URL 本身可能被扫描到；本插件的第一道防线是一次性高熵 token + 设备 Cookie。

### 方案 1：Tailscale Funnel（最省事，无需服务器）

1. 在电脑上安装并登录 Tailscale（需要能运行 `tailscale` CLI 的安装方式；官方 Windows 客户端即可）。
2. 在 Tailscale 管理后台为 tailnet 启用 HTTPS，并给节点开启 Funnel 权限（不同时期界面可能不同，按 Tailscale 文档操作）。
3. 把本机 18765 端口公开到 Funnel（命令以你的 Tailscale 版本为准）：
   ```powershell
   tailscale funnel 18765
   tailscale funnel status
   ```
4. 得到一个 `https://<机器名>.<tailnet>.ts.net` 地址；在 `remote-control-config.json` 中设置：
   ```json
   "publicBaseUrls": ["https://<机器名>.<tailnet>.ts.net"]
   ```
5. 重启 DSH Desktop，设置面板会出现「外网入口 · Tailscale Funnel」二维码。
6. Funnel 由 Tailscale 自己常驻，不需要本插件托管；确保电脑不睡眠、`tailscaled` 在运行。若你希望 Funnel 也随 DSH 启停，可以自己写一个监督脚本并通过 `tunnelScript` 配置。

### 方案 2：自建 VPS + SSH 反向隧道 + nginx（完全自控）

适合有任意一台云服务器和域名的用户（不限定服务商、地区或发行版；下面的域名、SSH 别名和端口都是示例）。请求路径：

```
手机 → https://remote.example.com（VPS nginx，TLS 终止）
     → VPS 127.0.0.1:18766（sshd 反向转发）
     → SSH 隧道 → 电脑 127.0.0.1:18765 → DSH 网页端
```

**服务器端**

1. 把域名解析到 VPS，安装 nginx 和 certbot，签发证书（`certbot certonly --webroot -w /var/www/certbot -d remote.example.com`）。
2. 参考 [examples/nginx-dsh-remote.conf](examples/nginx-dsh-remote.conf) 配置站点：`proxy_pass http://127.0.0.1:18766`，并保留 WebSocket 升级、`proxy_buffering off`、长超时等设置（DSH 的流式响应依赖它们）。修改示例里的域名、证书路径后 reload nginx。
3. 云服务器安全组只开放 80/443（以及 SSH 管理端口），不要对外暴露 18766。

**电脑端**

1. 配置 SSH 免密别名（`%USERPROFILE%\.ssh\config`），例如：
   ```sshconfig
   Host my-vps
       HostName <服务器 IP 或域名>
       User <用户名>
       IdentityFile ~/.ssh/id_ed25519
   ```
   测试 `ssh -N -T my-vps` 能建立连接且无需输入密码。
2. 复制 [examples/start-tunnel.ps1](examples/start-tunnel.ps1) 到固定位置，按文件顶部说明修改 `$SshTarget`（改成 `my-vps`）、`$RemotePort`（默认 18766）等变量。该脚本会保持隧道存活、断线重连、跟随 `remote-control-config.json` 里的端口变化，并看护父进程（DSH / Rust 内核）退出。
3. 在 `remote-control-config.json` 里设置（路径用绝对路径，反斜杠需 JSON 转义）：
   ```json
   "publicBaseUrls": ["https://remote.example.com"],
   "tunnelScript": "C:\\path\\to\\start-tunnel.ps1",
   "tunnelPwsh": "C:\\Program Files\\PowerShell\\7\\pwsh.exe"
   ```
   `tunnelPwsh` 可省略（会回退到环境变量 `DSH_PHONE_REMOTE_PWSH` 或 PATH 里的 `pwsh.exe`），但建议写明 PowerShell 7 的绝对路径以避免 PATH 解析到不合适的版本。示例脚本要求 PowerShell 7。
4. 重启 DSH Desktop。查看设置面板 / 状态接口中的 `tunnel.active`（以及 `tunnel.pid`）；关闭 DSH 后，监督脚本与它的 `ssh.exe` 子进程应当随之退出（`tunnel.active` 变为 `false`）。
   - **注意**：`tunnel.active` 只适用于由 `tunnelScript`/`tunnels` 管理的隧道；Tailscale Funnel 或 Cloudflare 控制台 Token 模式不由插件管理，`tunnel.active` 为 `false` 属正常。并且 `active: true` 只表示监督脚本进程存活，不代表 SSH/cloudflared 已连通，要结合脚本日志、VPS 上 `18766` 监听或 Cloudflare 后台状态判断。

> `tunnelScript` / `tunnelPwsh` 不限于 SSH，也不绑定任何服务器：任何遵守「接收 `-ParentPid`、常驻、自行重连」契约的监督脚本都可以用（例如维护 Tailscale Funnel 的脚本）。你也可以完全不配置它们，自己用计划任务/服务维护隧道。
>
> 旧配置兼容：2.0.0 及更早版本使用 `hkTunnelScript` / `hkTunnelPwsh`；2.0.1 起统一为上面的通用字段，但仍会识别旧字段（旧配置文件无需手动修改，写回配置时会自动迁移为新字段名）。

**验证**：在手机浏览器打开 `https://remote.example.com`，应看到配对页（未配对时）。在电脑上也可以直接检查 `netstat -ano | findstr :18765` 或状态文件里的监听信息。

### 方案 3：Cloudflare Tunnel（自有域名、固定 HTTPS，无需服务器）

Cloudflare Tunnel 由电脑主动连出，不需要公网 IP、端口映射或 VPS；域名固定、证书自动，支持 WebSocket/SSE。适合“家里网络快但境外 VPS 慢”的情况。前提：域名 DNS 托管在 Cloudflare（免费套餐即可，需把 NS 改成 Cloudflare 分配的两个），且域名/后缀要在 Public Suffix List 里（否则 Cloudflare 不允许添加站点；例如 `dpdns.org`、`us.kg` 等免费后缀通常可用，具体以 Cloudflare 是否接受为准）。

**一次性创建**（在电脑上，cloudflared 官方 CLI）：

```powershell
cloudflared tunnel login                        # 浏览器里授权，证书写到 ~/.cloudflared/cert.pem
cloudflared tunnel create dsh-remote-control    # 记下 tunnel UUID 和凭据 json 路径
cloudflared tunnel route dns dsh-remote-control dsh.example.com
```

然后写一个 `config.yml`（文件名自定，路径含空格/中文时要加引号）：

```yaml
tunnel: <tunnel-uuid>
credentials-file: C:\Users\<you>\.cloudflared\<tunnel-uuid>.json
ingress:
  - hostname: dsh.example.com
    service: http://127.0.0.1:18765
  - service: http_status:404
```

**接入插件**：复制 [examples/start-cloudflare-tunnel.ps1](examples/start-cloudflare-tunnel.ps1) 到固定位置，并在 `remote-control-config.json` 里配置（`tunnels` 可和 `tunnelScript` 同时存在，各占一条独立通道）：

```json
"publicBaseUrls": ["https://dsh.example.com"],
"publicLabels": { "dsh.example.com": "Cloudflare Tunnel" },
"tunnels": [
  {
    "name": "cloudflare",
    "script": "C:\\path\\to\\start-cloudflare-tunnel.ps1",
    "pwsh": "C:\\Program Files\\PowerShell\\7\\pwsh.exe"
  }
]
```

- 脚本默认读取 `%USERPROFILE%\.cloudflared\config.yml`，也可显式传 `-ConfigPath`（插件只按 `-ParentPid` 调用；如需其他参数，复制脚本后改顶部设置）。
- `publicLabels` 按主机名给二维码入口起显示名；不配则 `*.ts.net` 显示「Tailscale Funnel」、`*.sslip.io` 显示「自建服务器」，其它显示主机名。
- 重启 DSH 后，设置 → 远程控制 面板会出现「外网入口 · Cloudflare Tunnel」二维码；`/status` 的 `tunnel` 仍为第一条通道（兼容旧字段），`tunnels` 数组列出全部通道状态。
- 免费版 Cloudflare 单请求体上限约 100 MiB（以官方为准），超大文件上传会被 413；Cloudflare 在边缘终止 TLS，理论上可见明文流量（与 Tailscale Funnel 同类）。若需要额外一层门，可在 Zero Trust → Access 给该域名加策略。

### 方案 4：其它 HTTPS 隧道 / 反向代理

- Cloudflare Tunnel、frp、Caddy、nginx 等都可以，只要：公网入口使用 HTTPS、转发到 `127.0.0.1:18765`、支持 WebSocket 升级、关闭响应缓冲并放宽读取超时（否则 SSE/长轮询会卡住）。
- 把最终的公网 origin 写入 `publicBaseUrls`（例如 `["https://dsh.example.com"]`），并保证反向代理保留 `Host` 头（`$host`）且附带 `X-Forwarded-For`（插件据此识别公网请求并禁用访问码）。Cloudflare 会自动带上 `CF-Connecting-IP`，插件同样识别为公网请求。
- 如果入口是 `/subpath` 形式，本插件不支持（管理页和配对路径都按根路径设计），请使用独立子域名。

## 配置说明

配置文件位置：`%USERPROFILE%\.dsh\remote-control-config.json`（若设置了 `DSH_HOME`，则是 `%DSH_HOME%\remote-control-config.json`）。首次启动自动生成；修改保存后**重启 DSH Desktop** 生效（隧道脚本读取端口变化是实时的，但其余配置需要重启内核）。

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | `false` 时插件仍加载，但不监听端口 |
| `port` | `18765` | 手机入口端口。被占用时自动选空闲端口并写回配置；修改后重启生效 |
| `bind` | `["auto"]` | 监听地址。`auto` 自动发现本机私有 IPv4（10/8、172.16/12、192.168/16、100.64/10 Tailscale），并忽略回环。也可写具体 IP（如 `"192.168.1.10"`）；`0.0.0.0` 表示所有 IPv4 接口（慎用，配好防火墙）。可写多个 |
| `accessCodeEnabled` | `true` | 是否启用访问码配对（仅局域网/本机入口有效） |
| `accessCode` | 空 → 自动生成 6 位数字 | 访问码。留空并重启会重新生成；想手动更换可直接改这里 |
| `allowPublicAccessCode` | `false` | 是否允许公网入口也用访问码。默认关闭，公网只接受一次性 token |
| `pairTtlMinutes` | `30` | 二维码/一次性配对 token 有效期（分钟） |
| `deviceMaxAgeDays` | `30` | 设备 Cookie 最长有效期（天）；期间持续使用会滑动续期 |
| `logLevel` | `"info"` | 日志级别：`silent` / `error` / `warn` / `info` / `debug` |
| `upstream` | `""` | 上游 DSH 网页地址，一般留空，由插件自动探测。**目前只支持本机 `http://` 上游** |
| `publicBaseUrl` | `""` | 单个公网入口 origin（旧字段，兼容用）；填了它会和 `publicBaseUrls` 合并 |
| `publicBaseUrls` | `[]` | 公网入口 origin 列表（按顺序显示在面板/二维码里），例如 `["https://remote.example.com", "https://pc.tailxxxx.ts.net"]`。每一项会被归一化为 origin（`http://` 或 `https://` 均可；公网强烈建议 HTTPS） |
| `tunnelScript` | `""` | 可选的主隧道监督脚本绝对路径。非空时：内核启动后拉起并保持它运行；插件/DSH 退出时杀掉进程树。脚本必须以 `-ParentPid <内核 PID>` 形式接受参数并能自行重连（见示例）。旧版字段名 `hkTunnelScript` 仍兼容 |
| `tunnelPwsh` | `""` | 运行 `tunnelScript` 的 PowerShell 路径；留空时回退到环境变量 `DSH_PHONE_REMOTE_PWSH`，再回退到 PATH 里的 `pwsh.exe`。旧版字段名 `hkTunnelPwsh` 仍兼容 |
| `tunnels` | `[]` | 额外的独立隧道监督器列表，每项 `{name, script, pwsh}`，与主隧道同时运行、各自重启、插件退出时统一回收；`script` 为空的项忽略 |
| `publicLabels` | `{}` | 可选，公网入口显示名映射，键为主机名（如 `"dsh.example.com"`），值为短标签；未命中时按 `*.ts.net` / `*.sslip.io` 自动命名 |

**状态与生成文件**（与配置同目录）：

- `remote-control-state.json`：当前配对 token、过期时间、已配对设备列表（设备只存 secret 的 SHA-256 哈希、名称、User-Agent、时间戳）。**不要外传**；删除它会让所有手机需要重新配对。若 `%USERPROFILE%\.dsh` 对内核不可写，状态会写到插件目录的 `.runtime/remote-control-state.json`（状态接口的 `statePath` 会显示实际路径）；下次启动会合并两处设备。
- `remote-control-url.txt`：启动时写入的人读状态（管理页地址、手机入口、配置文件路径、诊断信息）。不含访问码与配对 token，但仍包含你的入口地址，谨慎分享。
- 配置文件里包含访问码和隧道脚本路径，请同样视为敏感文件（已在 `.gitignore` 中排除）。

**重置**：

- 只重置全部已配对设备：先完全退出 DSH，再删除实际状态文件（以状态接口 `statePath` 为准：默认是 `%USERPROFILE%\.dsh\remote-control-state.json`；若 `.dsh` 对内核不可写，则可能在插件目录的 `.runtime\remote-control-state.json`）。**如果两处文件都存在，建议两处都删**，否则只删主目录可能删不到 `.runtime` 里的设备；重启 DSH 后重新配对。只移除某台手机请在设置面板「已配对设备」里操作，不需要删文件。
- 只改访问码：修改 `accessCode` 后重启 DSH（或清空让插件重新生成）。
- 完全重置：停止 DSH，删除上述两个 JSON 文件及 `remote-control-url.txt`（含 `.runtime` 下的副本，如有），重启 DSH 后会生成全新的配置、访问码与 token。

## 本机管理接口与状态文件

设置面板不是唯一入口。DSH 本机网页服务上注册了以下路由（通常通过 `http://127.0.0.1:<DSH 端口>/...` 访问；DSH 端口每次启动可能变化，可从 `remote-control-url.txt` 或设置面板看到）：

| 路径 | 方法 | 说明 |
|---|---|---|
| `/__remote_control__/admin` | GET | 本机管理页：入口、二维码、访问码、设备列表、刷新/移除 |
| `/__remote_control__/status` | GET | 机器可读状态（JSON）：运行状态、端口、地址、设备、隧道状态 |
| `/__remote_control__/refresh` | POST | 轮换配对 token 并返回新二维码；需要请求头 `x-dsh-remote-control: 1` |
| `/__remote_control__/revoke` | POST | 移除设备，body 为 `{"id":"<设备 id>"}`；需要请求头 `x-dsh-remote-control: 1` |

这些路由只注册在 DSH 自己的本机网页服务上，**不会**经手机反代暴露（手机代理对 `/__remote_control__/` 只开放 `/pair`，其余返回 404）。`status` 返回的 `tunnel` 对象可用于确认主隧道监督状态（`configured` / `managed` / `active` / `pid` / `parentPid` / `lastError` 等），`tunnels` 数组按同样格式列出所有通道（含 `name`）。

例如在电脑上查看状态：

```powershell
$port = 5173  # 示例：换成当前 DSH 网页端口（见 remote-control-url.txt）
Invoke-RestMethod "http://127.0.0.1:$port/__remote_control__/status" | ConvertTo-Json -Depth 6
```

> 不要尝试通过公网入口访问 `/__remote_control__/status` 等路径——那不是设计用途，也拿不到数据。

## 安全模型

- **无云中继、无账号**：没有 `z.ai` 或其它外部账号；应用逻辑、配对状态、设备 Cookie 都在本机。数据是否离开电脑只取决于你配置的隧道（SSH / Tailscale 等）。
- **DSH 启动票据不出本机**：`connection.authenticatedUrl()`（DSH 0.2.x）或 `webserver/entry-url`（DSH 0.3.x）拿到的鉴权 URL 只通过带随机 secret 的回环 HTTP 交给 Rust 内核；手机端仅持有设备 Cookie，拿不到 DSH 票据。
- **配对 token**：32 字节随机值（base64url，43 字符），一次有效、默认 30 分钟；配对成功后立即轮换。链接使用 `/pair#t=<token>` fragment，浏览器不会把 fragment 发给服务器，配对页 JS 读取后以 POST 提交，因此不会落入 nginx/隧道访问日志或 Referer。旧式 `?t=` 链接仍兼容，但会进入访问日志，不建议分享。
- **公网仅二维码**：默认 `allowPublicAccessCode: false`；公网页面不显示访问码表单，公网 POST 访问码会被拒绝（403）。公网入口的安全边界因此是高熵一次性 token + 30 天设备 Cookie。
- **访问码**：6 位数字，只在本机/局域网入口可用；同一客户端 IP 10 分钟内连续错 5 次会锁定 10 分钟（使用 `X-Forwarded-For` 的最后一跳作为客户端 IP，避免共用出口 NAT 时误伤）。管理页/设置面板会显示当前访问码；如怀疑泄露，修改 `accessCode` 并重启。
- **设备 Cookie**：`dsh_rc_device`（HttpOnly、SameSite=Lax），服务端只存哈希；支持滑动续期。移除设备后服务端立即拒绝其 Cookie。
- **同源检查**：代理拒绝 `Origin` 与当前 Host 不一致、或 `Sec-Fetch-Site: cross-site` 的请求，防止别的网页借手机 Cookie 发起 CSRF；WebSocket 同样检查。Chromium 在 no-referrer 页面上做同源表单 POST 时发送的 `Origin: null`，仅在 `Sec-Fetch-Site: same-origin` 时放行。
- **手机权限 = 电脑网页端权限**：配对后手机可以做网页端能做的一切（读会话、发消息、审批、终端等）。只应配对自己的设备；不要把一次性链接或二维码截图转发给别人。手机丢失时，在设置面板移除该设备。
- **HTTPS**：公网必须由你的隧道/反代提供 HTTPS。插件只监听本机/局域网，不要用明文 HTTP 直接映射公网。
- **依赖与供应链**：Rust 依赖锁定在 `core/Cargo.lock`；Node 运行时依赖只有 `qrcode`（`ws` 仅测试用）。克隆后建议检查 `npm audit` 与 `cargo audit`。
- **漏洞报告**：发现安全问题请通过仓库的 GitHub Security Advisory 私下报告，不要直接公开利用细节。

## 可选：SSH 隧道监督脚本

`examples/start-tunnel.ps1` 是一份可直接修改使用的监督脚本，职责：

1. 以 `-ParentPid <Rust 内核 PID>` 启动（由插件自动传入）。
2. 读取 `remote-control-config.json` 的当前 `port`，用 `ssh -N -T -R 127.0.0.1:<RemotePort>:127.0.0.1:<port> <SshTarget>` 建立反向隧道。
3. SSH 退出后延迟重连；配置文件中的端口变化时自动用新端口重连。
4. 父进程（Rust 内核 / DSH）退出时关闭 `ssh.exe`；即使 DSH 异常退出，脚本也会在约 5 秒内自行结束。

使用时复制脚本到任意固定位置并编辑顶部设置；日志默认写入脚本同目录的 `logs/tunnel.log`。示例默认的 SSH 别名、远端端口和域名都是占位值，可按你的 VPS 实际情况修改；更换 `$RemotePort` 时记得同步修改 nginx 的 `proxy_pass`。如果不想用 SSH，也可以写自己的监督脚本（例如维护 Tailscale Funnel）并同样填进 `tunnelScript`。

## 从源码构建

预编译的 `bin/dsh-remote-core.exe` 已随仓库提供。普通用户可以跳过本节；只有修改 Rust 代码或想自行验证构建时才需要。

**工具链要求**

- **Windows 10/11 x64**：`x86_64-pc-windows-gnu` 工具链 + MinGW-w64（`x86_64-w64-mingw32-gcc.exe`、`dlltool.exe`，例如 WinLibs）在 `PATH` 中；PowerShell 7.6.5。
- **Linux x64**：`x86_64-unknown-linux-gnu`（默认 stable 工具链）+ `gcc` / `cc`；或 `x86_64-unknown-linux-musl` 可静态链接。不需要 PowerShell。
- Node.js ≥ 22
- 第一次构建需要联网下载 Cargo 依赖；Windows 也可用 `scripts/install-rust.ps1` 安装 Rust（仍需自行安装 MinGW-w64），Linux 用 rustup 官方脚本即可。

**构建与测试命令**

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
npm test                                           # Node 集成/冒烟测试（隧道用例会改用 bash 监督器）
```

也可以直接运行跨平台 Node 脚本：`npm run build:rust` 与 `npm run test:rust`（Windows 自动转调 `.ps1`，Linux/macOS 调 `cargo`）。

- `scripts/build.ps1` 支持 `-Debug`（构建 debug 版）以及 `-RustupHome` / `-DlltoolShimDir` 参数（或环境变量 `DSH_RUST_HOME` / `DSH_DLLTOOL_SHIM_DIR`）。
- `scripts/test-rust.ps1` 接受相同参数。
- 构建产物在 `core/target/`（已忽略）；Cargo 临时文件放在仓库根的 `tmp/`（已忽略）；若仓库根存在 `.cargo/` 缓存会优先使用它。
- 检查放仓库的路径如含中文/非 ASCII 字符，MinGW 的 `dlltool` 可能无法处理。请优先把仓库放在纯 ASCII 路径（例如 `C:\src\dsh-remote-control`）。如果无法避免，构建脚本会切换到 `rust-lld` + `scripts/dlltool-shim.mjs`，并在编译时重映射本地路径；此时需要同时提供 `-RustupHome <ASCII 的 rustup home>` 与 `-DlltoolShimDir <ASCII 可写目录>`。
- Rust 核心的环境契约（由 `relay.js` 设置）：`DSH_HOME`、`DSH_REMOTE_UPSTREAM`、`DSH_REMOTE_TICKET_URL`、`DSH_REMOTE_TICKET_SECRET`、`DSH_REMOTE_ADMIN_SECRET`、`DSH_REMOTE_PARENT_PID`、`DSH_PHONE_DATA_DIR`（可写数据目录兜底；内核在其下使用 `.runtime/`）。正常使用无需手动设置。
- **模块声明顺序有讲究（`core/src/main.rs`）：`mod auth;` 必须保持在模块列表最后。** 在本工具链（`rust-lld` + `x86_64-pc-windows-gnu`）下，把 `auth` 放到其它模块之前会生成一个在 `main` 之前就以 `STATUS_ACCESS_VIOLATION` 崩溃的二进制——源码逐字节相同，只挪这一行就好，已双向各验证 3 次。原因是 codegen/链接布局，不是代码问题。调整模块顺序或新增模块后，务必重新跑 `npm test` 并实际启动一次内核（`cargo test` 通过不代表二进制能启动：它构建的是测试 harness）。

## 测试

```powershell
# Rust 单元测试（33 个）：config 归一化/secret 哈希（7）、配对页渲染（2）、以及 request.rs 里 26 个请求分类与转发逻辑的安全决策测试（跨站判定、公网入口判定、锁定键、token 校验、Location 重写、转发头剥离等）
pwsh -NoProfile -File scripts/test-rust.ps1

# Node 冒烟/集成测试（17 个，使用 bin/dsh-remote-core.exe / bin/dsh-remote-core-linux-x64）
npm test
```

测试覆盖：

- **Rust 内核**（mock DSH + mock ticket 回调）：本地/公网配对页、公网拒绝访问码、Chromium `Origin: null` 同源 POST、一次性 token 复用、DSH 票据交换与 401 重试、滑动续期、API 代理的 Host/Origin 重写、跨站请求拒绝、WebSocket echo、刷新/撤销设备、端口写回。
- **管理页脚本**：内联脚本在 `<head>` 执行时 `#root` 尚不存在；模拟 DOM 就绪后断言页面能渲染（防止 `getElementById('root')` 提前求值导致页面永远停在「读取中…」）。
- **隧道生命周期**：主隧道与 `tunnels` 附加通道都由内核拉起、都是内核子进程并收到内核 PID，在内核退出/信号时一起退出。Windows 用两个 dummy PowerShell 监督器 + `taskkill /T /F`；Linux 用两个可执行的 bash 监督器 + 进程组信号（SIGTERM → 清理 → 退出）。
- **配对兼容与状态持久化**：模拟 WebKit 的 `Origin: null`（无 Sec-Fetch-Site）配对 POST 不再 403；跨站顶层导航可正常换票，`dsh-auth-*` Cookie 的 `SameSite=Strict` 会被改写为 `Lax`；DSH home 不可写时状态自动落到 `DSH_PHONE_DATA_DIR/.runtime` 并成功落盘。
- **Node 包装器**（假 DSH 宿主）：Rust 内核启动、host 状态路由与二维码 SVG、管理页、refresh CSRF 守卫、revoke 校验，以及插件 dispose 后手机监听关闭。
- **DSH 版本兼容**（`test/wrapper.compat.test.mjs`）：分别模拟 DSH 0.2.x 的 `connection.authenticatedUrl()` 与 DSH 0.3.x 无 `connection` 服务、仅通过 `webserver/entry-url` 发布票据的宿主；断言路由声明 `auth: 'anonymous'`、两种票据通道都能完成配对→换票→进入应用，并锁定清单里没有 `engines.dsh` / `@deepseek-ai/dsh*` peer 依赖。

测试不需要真实 DSH profile、不会安装插件，也不会改动你的 live 配置。Windows 的隧道用例用 `pwsh`（或 `DSH_TEST_PWSH` 指定的 PowerShell）启动 dummy 脚本；Linux/macOS 用 `/bin/bash` 启动可执行 dummy 监督器。已在 Linux（Debian 12 + DSH 0.3.0-rc.3）上实测全部 6 个 Node 用例通过，并在真实 DSH `dsh web` 中完成配对→换票→首页→WebSocket 的端到端验证。

## 常见问题排查

**设置里没有「远程控制」**
- 确认插件已安装并启用；安装的是仓库根目录；没有同时安装同名旧版；安装后完全重启了 DSH Desktop。

**同一局域网手机打不开入口**
- 手机和电脑是否在同一局域网（通常同一 Wi-Fi；访客网络/AP 隔离可能禁止互访）？
- 地址是否是电脑当前的局域网 IP、端口是否是配置里的 `port`？看 `remote-control-url.txt` 或设置面板。
- Windows 防火墙是否允许专用网络入站 TCP 18765？
- 手机是否手动输入了 `https://`？局域网入口是 `http://`。

**公网入口 502 / 打不开**
- 先确认 DSH Desktop 正在运行、电脑没有睡眠/休眠；Rust 内核由插件拉起，DSH 关闭后入口就会停止。
- 自建 VPS 方案：检查 SSH 隧道是否在线（`tunnel.active` 且日志有连接记录、VPS 上 `127.0.0.1:<RemotePort>` 在监听）、VPS 上 nginx 是否指向 `127.0.0.1:<RemotePort>`、SSH 是否免密成功、云安全组是否放行 443。看脚本同目录 `logs/tunnel.log`。
- Tailscale Funnel：`tailscale funnel status` 是否正常、节点是否在线；Funnel 需要由你自己保持运行。
- DSH 重启后本机端口会变化，插件会自动探测；你的外部反代/隧道应指向插件固定的监听端口（默认 18765），而不是 DSH 的网页端口。

**公网提示「只接受一次性配对链接」/看不到访问码输入框**
- 这是默认安全策略：公网入口不接受访问码。请扫最新二维码，或使用完整的一次性链接（`#t=` 后内容必须保留）。要强制启用访问码可设 `allowPublicAccessCode: true`，但不推荐。

**扫码/打开链接后 token 无效或过期**
- 二维码默认 30 分钟有效且一次有效；配对成功后旧码立即作废。在设置面板点「刷新」重新扫描。
- 如果通过聊天软件转发链接时被吞掉 `#t=...`，请改用二维码，或确认链接完整。

**手机反复要求配对 / 刚配对又回到配对页**
- 浏览器是否禁用了 Cookie、使用了无痕模式，或清理了站点数据？iOS 的「阻止跨站点跟踪」一般不影响，但需允许站点 Cookie。
- 是否换了入口地址（IP ↔ 域名、http ↔ https）？设备 Cookie 按主机名隔离（**不按端口**），换域名/IP 都要重新配对；仅换端口通常不需要，前提是 Cookie/设备都还在。
- 设备是否超过了 30 天未使用，或已在面板被移除？重新配对即可。

**忘记访问码 / 访问码被锁**
- 访问码可在电脑设置面板/管理页查看；连续输错 5 次会锁定该 IP 10 分钟，等待或换一条入口即可。怀疑泄露时直接改配置里的 `accessCode` 并重启 DSH。

**公网 HTTPS 能用但页面不刷新 / 流式输出卡住 / WebSocket 失败**
- 反向代理需支持 WebSocket 升级，并关闭响应缓冲、放宽读超时；参考 [examples/nginx-dsh-remote.conf](examples/nginx-dsh-remote.conf)（`Upgrade`/`Connection`、`proxy_buffering off`、`proxy_read_timeout`）。
- 检查中间是否还有 CDN/代理缓冲；Cloudflare 等默认可能缓冲 SSE，需要相应配置。

**上传大文件报 413 / 失败**
- Rust 内核请求体上限 128 MiB；如果经过 nginx，同时检查 `client_max_body_size`（示例为 64m，可按需调大）。

**隧道没有启动**
- 检查配置里 `tunnelScript` 路径是否存在、`tunnelPwsh` 是否为有效的 PowerShell 7 路径或 `pwsh.exe` 是否在 PATH；旧版配置的 `hkTunnelScript` / `hkTunnelPwsh` 也会被识别。
- 看设置面板/状态接口里的 `tunnel.active`、`tunnel.lastError`，或状态文件；看隧道脚本的日志（示例为 `examples/logs/tunnel.log`）。
- 脚本需接受 `-ParentPid`，并自行处理断线重连；示例脚本可直接对照。

**端口 18765 被占用**
- 插件会自动选择空闲端口并写回配置。若你用了自定义隧道脚本/反向代理，请让它们读取配置里的 `port`（示例脚本已支持），或把固定端口让出来。

**手机端能看到 DSH 但部分操作无响应**
- 手机拿到的是与电脑相同的网页端；部分浏览器后台标签会被系统挂起 WebSocket，切回前台后刷新即可。若仍有问题，试着在同一局域网入口复现，并在电脑浏览器打开 DSH 对比。

## 已知限制

- Windows x64 与 Linux x64 已支持；macOS 未实测（Unix 代码路径应与 Linux 相同）。Windows 需要 PowerShell 7 才能用 PowerShell 隧道监督脚本；Linux 的隧道监督脚本用 bash/sh，直接执行。
- 没有原生 App，也不做屏幕串流；手机端就是手机浏览器里的 DSH 网页端。
- Rust 内核目前只支持 `http://` 上游（DSH 本机网页服务）；不支持把内核接到远程 HTTPS 上游。
- 请求体在内存中完整缓冲（上限 128 MiB），响应体是流式透传；超大上传会占用较多内存。
- 上游连接不做连接池，每个请求新建本机 TCP 连接；单用户场景足够，但不是高并发代理。
- 插件本身不做 NAT 穿透，也不托管公网入口；公网访问依赖你自己的 Tailscale Funnel / Cloudflare Tunnel / VPS / 其它隧道。
- Cloudflare 免费版单请求体上限约 100 MiB（以官方为准），超大上传可能 413；Cloudflare 在边缘终止 TLS，能看到明文流量。免费二级域名所有权归平台，长期使用建议换成自己的付费域名。
- 多个公网入口各自独立配对；切换域名/IP 需要重新配对，仅换端口通常不需要。Tailscale Funnel 或 Cloudflare Token 服务不由插件的隧道管理器托管，`tunnel.active: false` 属正常。
- 旧版配置字段 `hkTunnelScript` / `hkTunnelPwsh` 仍作为兼容别名读取；新配置请使用 `tunnelScript` / `tunnelPwsh`。
- 目前未发布 npm 包，也没有自动更新机制；升级请 `git pull` 后重启 DSH（若 `core/` 或 `bin/dsh-remote-core*` 有更新，先重新运行 `scripts/build.ps1` / `scripts/build.sh` 或使用拉取到的新二进制）。
- 已实测 DSH `0.2.2-rc.1` 与 `0.3.0-rc.3` 的插件接口（`webServer`、`connection.authenticatedUrl`、`webserver/entry-url`、`plugin_manager`）；见[DSH 版本兼容性](#dsh-版本兼容性)。若 DSH 未来彻底改变插件注册/路由机制，仍需跟进适配。

## 目录结构

```text
dsh-remote-control/
├─ relay.js                     Node 宿主薄包装（DSH 集成、ticket 回调、QR、子进程生命周期）
├─ client.js                    设置 → 远程控制 面板（浏览器端）
├─ lib/pages.js                 本机管理页模板（配对页/错误页由 Rust 内核 core/src/pages.rs 渲染）
├─ cordis.patch.yml             DSH bundle patch（插入宿主插件）
├─ package.json                 插件与包信息（dsh.bundle / dsh.client）
├─ bin/
│  ├─ dsh-remote-core.exe       预编译 Rust 内核（release，Windows x64）
│  ├─ dsh-remote-core-linux-x64 预编译 Rust 内核（release，Linux x86_64）
│  └─ dsh-remote-core           Linux 通用名（relay.js 也会查找）
├─ core/
│  ├─ Cargo.toml / Cargo.lock   依赖锁定（Windows 依赖使用 target.'cfg(windows)'，Unix 使用 libc）
│  └─ src/
│     ├─ main.rs                共享类型（App 等）、监听循环、状态文件、启动
│     ├─ request.rs             请求分类与转发决策（纯函数，含单元测试）
│     ├─ auth.rs                配对/鉴权/票据/管理 API/请求入口路由
│     ├─ proxy.rs               HTTP 与 WebSocket 反代
│     ├─ state.rs               配置/状态持久化、地址发现
│     ├─ config.rs              配置/状态序列化与归一化
│     ├─ pages.rs               配对页/错误页渲染
│     └─ tunnel.rs              隧道监督脚本子进程、进程组/父进程看护（Windows/Unix 分支）
├─ scripts/
│  ├─ build.ps1                 Windows release/debug 构建 → bin/dsh-remote-core.exe
│  ├─ test-rust.ps1             Windows cargo test
│  ├─ build.sh                  Linux/macOS 构建 → bin/dsh-remote-core + bin/dsh-remote-core-<os>-<arch>
│  ├─ test-rust.sh              Linux/macOS cargo test
│  ├─ build-rust.mjs            跨平台 npm run build:rust 入口
│  ├─ run-rust-tests.mjs        跨平台 npm run test:rust 入口
│  ├─ install-rust.ps1          安装 Rust GNU 工具链（可选）
│  ├─ rust-env.ps1              Windows 构建/测试共享环境初始化
│  └─ dlltool-shim.mjs          非 ASCII 路径下的 dlltool 兼容层
├─ test/
│  ├─ rust-core.smoke.test.mjs  Rust 内核 + 隧道生命周期 + 状态回退测试
│  ├─ browser-compat.test.mjs   旧内核预览兼容层测试
│  ├─ wrapper.smoke.test.mjs    Node 包装器 + 假 DSH 宿主测试
│  └─ wrapper.compat.test.mjs   DSH 0.2.x / 0.3.x 票据通道与清单兼容测试
├─ examples/
│  ├─ start-tunnel.ps1          可选的 SSH 反向隧道监督脚本（Windows）
│  ├─ start-cloudflare-tunnel.ps1 可选的 Cloudflare Tunnel 监督脚本（Windows）
│  ├─ start-tunnel.sh           可选的 SSH 反向隧道监督脚本（Linux/macOS）
│  ├─ start-cloudflare-tunnel.sh 可选的 Cloudflare Tunnel 监督脚本（Linux/macOS）
│  └─ nginx-dsh-remote.conf     nginx TLS 反代示例
├─ docs/
│  ├─ README.md                 四种入口总览 + 通用安装/配对 + 给 AI Agent 的部署规范
│  ├─ 01-lan-wifi.md            局域网手册
│  ├─ 02-tailscale-funnel.md    Tailscale Funnel 手册
│  ├─ 03-vps-ssh-nginx.md       自建 VPS + SSH 隧道 + nginx 手册
│  └─ 04-cloudflare-tunnel.md   Cloudflare Tunnel 手册
├─ README.md
└─ LICENSE
```

## 许可证

MIT，见 [LICENSE](LICENSE)。欢迎 Issue / PR；安全问题请走 GitHub Security Advisory 私下报告。
