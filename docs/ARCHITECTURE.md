# dsh-remote-control 架构说明

本文写给修改本仓库的开发者，只记录不变的设计决策、数据流、契约与防错清单。
配置字段、默认值、生效分类、契约常量、状态文件与本机管理接口的唯一 home 是 [CONFIG.md](CONFIG.md)。
部署与配对操作见 [README.md](README.md)，升级、备份与回退见 [UPGRADING.md](UPGRADING.md)，Node 宿主与浏览器端的模块手册见 [NODE-HOST.md](NODE-HOST.md)。
维护者全局规则见 [../AGENTS.md](../AGENTS.md)，构建与测试命令见 [../CONTRIBUTING.md](../CONTRIBUTING.md)。
本文内链接均为相对路径；跨文档默认指向整个文档，只有需要定位到 CONFIG 的具体小节时才用锚点。

## 1. 系统定位与信任边界

- 自托管、无云中继、无账号：应用逻辑、配对状态、设备凭据与代理全部在本机完成，插件不登录任何外部账号，也不提供中继服务。
- 数据离开这台电脑只取决于用户配置的入口：默认只访问本机回环上游与用户配置的公网入口（诊断探测），不发起其它外部网络请求，无遥测；`upstream` 与票据回调只校验 `http` scheme、不强制 host 为回环，手改 `upstream` 或环境变量指向其它 http 地址时会访问该地址。
- 四个角色：DSH 宿主插件 `relay.js`（Node 薄包装）、Rust 内核 `dsh-remote-core`（鉴权与代理数据面）、浏览器端 `client.js`（设置面板与兼容层）、用户自备的入口反代或隧道（TLS 终止）。
- 信任边界：配对成功后，远程设备获得这台电脑 DSH 网页端的能力（看会话、发消息、审批、终端输出）；面板开关 `panelAccess` 不改变这些能力，只决定这台设备能否打开远程管理面板、调用控制面接口。
- 面板不是安全边界：能操作这台电脑的人（改本机文件，或已配对会话本身能跑命令）等价于已持有面板；内核按 `panelAccess` 分级的只是接口可达范围，不是操作者身份。它收敛的是误操作与影响范围：换访问码、改配置、撤销设备默认只在本机发生，远程设备须被显式打开，也随时可收回。
- 单用户、单实例假设：一个 DSH 进程、一个内核子进程、一份生效配置（至多一个可写副本）；不做多租户、并发容量与跨进程协调设计。
- 插件不是系统服务：DSH 退出后远程入口随之停止；HTTPS 由用户入口提供，插件不终结 TLS，也不应把明文 HTTP 端口直接暴露到公网。
- 内核进程是 DSH 进程的子进程，生命周期跟随 DSH；Node 包装不承载远程流量，只负责 DSH 宿主集成。

## 2. 组件与数据流

### 2.1 一次远程请求的路径

1. 另一台设备的浏览器访问用户入口（局域网地址、Tailscale、自建反代或 Cloudflare Tunnel）。
2. 用户自备的反代或隧道终止 TLS，把请求转发到内核的远程监听器；实际端口以 `effectivePort` 为准。
3. `handle_remote_request` 是远程流量的唯一入口：先处理配对页与 `/__remote_control__/whoami`，再按设备的面板开关决定 `/__remote_control__/*` 白名单是否放行，最后做同源检查并交给 `proxy_http` 或 `proxy_ws`。
4. HTTP 请求发往 DSH 网页服务：上游 origin 来自 relay 的 `webServer.getOrigin()`，内核为每次上游尝试新建一条本机回环连接。
5. 响应头经改写后流式回传；只有 PDF 预览 chunk、401 登录页回退、Location 与 Set-Cookie 改写涉及有界缓冲或改写。
6. WebSocket 在握手后按原始 TCP 双向透传帧；远程设备的会话、终端与审批都经这条路径到达 DSH 原生网页端。

### 2.2 三个本机 HTTP 监听面

- 远程监听器：按 `bind` 绑定；`auto` 发现私有 IPv4（10/8、172.16/12、192.168/16、100.64/10）以及接口名含 `tailscale` 的非私有 IPv4，忽略回环也不广告回环；显式 IP 与 `0.0.0.0` 按配置；非通配绑定时额外监听 `127.0.0.1`。
- 端口回退：`config.port` 被占用或为 `0` 时最多尝试 4 个候选端口（首次绑定加 3 次空闲端口重试），绝不回写 `config.port`；请求端口、实际端口、是否回退见状态 `requestedPort`、`effectivePort`、`portFallback`，其中 `portFallback` 仅在 `requestedPort != 0` 且实际端口不同时为 true（`port=0` 不标回退）。
- 管理监听器：`127.0.0.1` 上的随机端口，只接受带 `x-dsh-core-secret`（relay 生成的随机 `DSH_REMOTE_ADMIN_SECRET`）的请求，不暴露给任何浏览器。
- 管理监听器路由：`GET /status`、`GET|POST /config`、`POST /config/apply`、`POST /access-code`、`POST /refresh`、`POST /revoke`、`POST /device-panel`、`POST /keep-awake`；其它路径 404，方法不符 405。
- 票据回调：relay 在 `127.0.0.1` 随机端口上的 `GET /ticket`，要求 `x-dsh-core-secret: DSH_REMOTE_TICKET_SECRET`，返回 `{url}` 或 `{error}`。

### 2.3 relay（Node 宿主）契约

- 只注入 `webServer`；`connection`、`logger`、`ctx.on` 全部懒读取，缺失即降级。
- 注册 DSH 本机网页路由：`/__remote_control__/` 下的 `status`、`admin`、`refresh`、`revoke`、`device-panel`、`keep-awake`、`doctor`、`config`、`config/apply`、`access-code`，以及 `/__remote_ui__/dirs`。
- 向内核提供启动票据回调；给 `/status` 与 `refresh`、`revoke`、`device-panel`、`keep-awake` 的响应用 `qrcode` 本地生成二维码 SVG（按 URL 缓存，上限约 32 条）。
- 提供运行诊断 `/doctor`：探测上游、局域网地址、配对状态、隧道监督进程与每个公网入口，输出语言中立的 `{code,status,params}` 项。
- 串行管理内核进程：单一 lifecycle 队列、`generation` 守卫、`restartCore`、经管理监听器访问内核的 `coreRequest`、配置写锁与重启互斥。
- 只用不透明字节做配置回滚缓存，不解析、不合并、不构造配置 JSON（见「配置回滚缓存」）。
- 内核路径查找顺序：`DSH_REMOTE_CORE` → `bin/` 平台内核 → `core/target/{release,debug}`。
- 环境契约：`DSH_HOME`、`DSH_REMOTE_UPSTREAM`、`DSH_REMOTE_TICKET_URL`、`DSH_REMOTE_TICKET_SECRET`、`DSH_REMOTE_ADMIN_SECRET`、`DSH_REMOTE_PARENT_PID`、`DSH_REMOTE_DATA_DIR` 由 relay 显式注入；`DSH_REMOTE_PWSH` 不是 relay 注入项，而是从 DSH 进程环境透传、由内核隧道模块读取（该回退仅 Windows 实际生效）。

### 2.4 启动 ready 协议与退出

- 内核 stdout 只输出一行 JSON：`{ready:true, adminPort, proxyPort, requestedPort, effectivePort, running, upstream, upstreamSource, tunnelManaged}`，不输出其它内容。
- ready 行必须在全部启动事务完成后输出：配置首次创建、访问码生成、覆盖采纳、状态写回、监听绑定、状态文件写入、隧道管理器创建、keep-awake 申请；此时 `activeRevision` 已定稿。
- relay 把第一行可解析为 `ready:true` 且 `adminPort>0` 的 stdout 行作为就绪信号；其余 stdout 与 stderr 只进日志；15 秒超时则杀掉子进程树并判定启动失败。
- 就绪后 relay 立刻调用 `GET /config` 刷新回滚缓存（`refreshLastApplied`），`waitForCore` 不会早于缓存刷新返回。
- 启动前置：票据回调地址先就绪才拉起内核；票据回调失败或内核二进制缺失只记 `coreError`，不拖垮 DSH。
- 内核致命退出：上游不可用且非安全模式 `exit 2`；管理监听绑定失败 `exit 3`。
- 退出回收：插件 `dispose` 杀内核进程树（Windows `taskkill /T /F`，Unix 先杀进程组再杀进程）；Unix 下内核自成进程组。
- 父进程看护：内核用 `DSH_REMOTE_PARENT_PID` 看护 DSH 进程（Windows `OpenProcess` + `WaitForSingleObject`，Unix 轮询 `getppid()`），父进程消失即回收全部隧道监督器并退出；Unix 另捕获 SIGTERM/SIGINT 回收隧道后退出。
- 安全模式与 `enabled=false` 的内核同样受父进程看护，不会在 DSH 退出后成为孤儿。
- 内核意外退出由 relay 自动重建：按指数退避与尝试预算启动下一代内核（数值与覆盖方式见 [CONFIG](CONFIG.md) 契约常量），而不是留下一个已退出的内核。
- 重建窗口内，relay 的 `__remote_control__` 路由请求经 `waitForCore` 等待重建完成，等待超过 `RESTART_WAIT_TIMEOUT_MS` 才返回 `503 core-restarting` 与 `retry-after: 1`；公网页面入口由内核代理端口直接服务，内核尚未重新监听时对外是 502。
- 重建的取消以 `generation` 为准：`dispose`、配置重启与手动停机都会 `generation++`，自动重建不会复活一个被有意停掉的内核；`doStopCore` 与 `dispose` 另外立即清掉排期定时器并释放屏障，配置事务期间的重建改为延迟执行而不是丢弃。
- 重建是幂等的：内核进程仍存活且已就绪时 `doStartCore` 直接返回成功，恢复路径不会复制出第二个内核进程。
- 预算耗尽后不再自动尝试，停在 `coreFailed`，并在 `/status` 的 `coreSupervisor.exhausted` 与 `coreSupervisor.lastStderr` 里可见。

### 2.5 配对流程

1. 面板与状态给出的一次性配对链接形如 `<base>/__remote_control__/pair#t=<token>`；`base` 是公网入口 origin 或 `http://<advertised-ip>:<effectivePort>`。
2. token 放在 URL fragment，浏览器不会把它发给服务器；配对页内联 JS 读取后以 POST 提交到 `/__remote_control__/pair`，因此不落入反代访问日志、Referer 或隧道日志。
3. 旧式 `?t=` 查询参数仍兼容（`GET /pair?t=` 或访问 `/__remote_control__/?t=` 直接完成配对），但会进入访问日志，不应再分享。
4. 每次成功配对：创建设备（随机 id 与高熵随机 secret，只保存 secret 的 SHA-256 base64url 哈希）→ 立即轮换配对 token → `303` 到 `/` 并 `Set-Cookie: dsh_rc_device=<id>.<secret>; Path=/; HttpOnly; SameSite=Lax; Max-Age=…; Expires=…`。
5. 之后的请求靠设备 Cookie 鉴权；已配对浏览器打开旧配对链接直接 `303` 到 `/`；无效或过期的 token 返回 `410` 过期页。
6. 当请求的 Cookie 里没有当前上游对应的 `dsh-auth-<b64url(sha256(upstream authority))>` 时，内核向上游请求 URL 追加 `?token=<启动票据>`（替换已有的 `token` 参数），由 DSH 完成校验并下发自己的 `dsh-auth-*` 会话 Cookie。
7. 启动票据只经带随机 secret 的回环回调交给内核，内核按进程缓存一份；另一台设备的浏览器只持有设备 Cookie 与 DSH 会话 Cookie，不参与票据获取。
8. DSH 重启或升级导致会话 Cookie 失效时自动续期：上游端口变化使 `dsh-auth-*` Cookie 名对不上时，下一次请求直接重复第 6 步；同名 Cookie 过期时，下一次导航请求收到 401 后由重试重复第 6 步；无需重新扫码或重新配对。

## 3. 关键决策与契约

### 鉴权、配对与 Cookie

- 配对 token 是高熵随机值，一次有效并在配对成功后立即轮换（长度与默认有效期见 [CONFIG.md 契约常量](CONFIG.md#契约常量)）；内核启动时为空或过期、访问 `/status` 发现过期、以及显式 `/refresh` 都会轮换。
- 设备 Cookie 的 secret 只在状态文件保存 SHA-256 哈希，校验用常量时间比较；移除设备后其 Cookie 的下一请求即失效。
- 设备 Cookie 用 `HttpOnly`、`SameSite=Lax`、`Path=/`，同时带 `Max-Age` 与 `Expires`（兼容旧 Safari 重启后保留）；导航请求与 `/api/*` 响应会滑动续期；`lastSeenAt` 最多每 60 秒写一次。
- 设备过期只在启动时按 `deviceMaxAgeDays` 清理；运行期调小有效期不会立即移除已有设备。
- 面板访问：状态文件里的 `panelAccess` 布尔值是唯一来源，缺字段即 `false`；旧文件的 `admin` / `adminUpdatedAt` 只作读取别名，任何写入只写 `panelAccess` / `panelAccessUpdatedAt`；`authenticate` 一次返回设备 id 与面板开关。远程 `/__remote_control__/*` 的放行只由内核判定，relay 不重复判别——内核代理把 Host/Origin 改写成上游值、连接来自回环，宿主侧的回环 / Host / Origin 门禁对代理请求恒真，不能当成本机判别器。
- 面板持久化：陈旧状态文件不得在合并路径上复活已收回的面板访问，写状态失败不得谎报成功；合并顺序、平手规则与 503 形态见 [CONFIG · 状态与生成文件](CONFIG.md#状态与生成文件)。
- 转发给上游的 Cookie 是请求自带的整条 Cookie 头（包含 `dsh_rc_device`）；该 Cookie 是插件自用，但实现会透传，安全分析不得假设它不离开内核。
- 回传上游 `Set-Cookie` 时，`dsh-auth-*` 的 `SameSite=Strict` 改写为 `SameSite=Lax`，避免从其它 App 打开时在换票重定向链上丢 Cookie；CSRF 由内核的同源检查兜底。
- 公网入口判定（`is_public_request`）：对端是回环且带 `X-Forwarded-For` 或 `CF-Connecting-IP`，或 Host 头命中已配置的公网入口主机名（大小写不敏感，只比较主机名、不比较端口，缺省或其他端口同样命中）。
- 非回环对端自带转发头不算公网入口：局域网设备不能靠伪造 `X-Forwarded-For` 改变自己所在的判定分支。
- 访问码默认只在非公网入口可用；公网入口开启访问码登录时只显示扫码页，提交访问码返回 `403` 公网拒码页；`allowPublicAccessCode=true` 才放开；`accessCodeEnabled=false` 返回 `403` 访问码关闭页。
- 访问码的自动生成与 `/access-code` 的 `set` 动作都限定为固定位数的纯数字（见 [CONFIG.md 契约常量](CONFIG.md#契约常量)）；手改 `accessCode` 允许自定义字符串（`access_meta` 标为 `custom`）。
- 访问码锁定：键为 `client_ip`（`X-Forwarded-For` 最后一段 → `CF-Connecting-IP` → 对端地址，IPv4-mapped IPv6 归一为 IPv4）；同一 IP 在窗口内累计输错达到阈值即临时锁定（阈值与窗口见 [CONFIG.md 契约常量](CONFIG.md#契约常量)），锁定期间返回 `429`；仅 POST 提交正确 token 或正确访问码才清除计数（旧式 GET `?t=` 配对成功不清计数）；锁定表只在内存，重启清零，只作用于访问码路径。
- 配对 POST 请求体上限 16 KiB，接受 JSON（`t`/`token`、`code`）或表单编码；token 无效返回 `410`，访问码错误返回 `401` 配对页并提示剩余次数。
- 未配对请求的分流：WebSocket 握手 `401` 文本；文档导航（GET/HEAD 且 `Accept` 含 `text/html`，或路径为 `/`、`/index.html`）返回配对页；`/api/*` 返回 `401` JSON `pairing-required`；其余 `401` 文本。
- 远程监听器路由：`/__remote_control__` 与 `/__remote_control__/` 只做配对页或 `?t=` 配对；`/__remote_control__/pair` 做 GET 页面、GET `?t=` 配对或 POST 配对；`/__remote_control__/whoami` 对任何已配对设备返回 `{ok, local:false, panelAccess, deviceId}`；其余 `/__remote_control__/*` 仅 `panelAccess` 为真的设备命中白名单——`status`、`doctor`、`refresh`、`revoke`、`keep-awake`、`config`、`config/apply`、`access-code`、`device-panel`——其他路径与任何 WebSocket 升级一律 `404`。
- 远程路径在判定前先拒未归一化形式：反斜杠（含 `%5c`）、点段与编码点段一律 400（触发条件见 [CONFIG · 暴露范围](CONFIG.md#暴露范围)）——上游把反斜杠当分隔符并按 WHATWG 折叠点段，只按字面前缀判定会被绕过。
- DSH 宿主侧注册的 `/__remote_control__/*` 管理路由与配置路由只存在于 DSH 本机网页服务；远程设备只有 `panelAccess` 为真者经内核白名单可达，`/admin` 本机管理页仍只在本机可用。
- `/__remote_ui__/dirs` 有意开放给已配对远程设备：它不在 `/__remote_control__/` 命名空间下，经代理到达 DSH，供远程页面「添加工作区」浏览宿主目录；宿主路由声明 `auth: 'anonymous'`，处理器要求 `x-dsh-remote-control: 1`，且内核只转发已配对设备；它没有路径白名单（宿主操作者自己的机器），每层最多返回 1000 项，返回绝对路径（相对输入按宿主 cwd 解析）。
- 同源检查（`is_cross_site`）：`Sec-Fetch-Site: cross-site` 直接拒绝；有 `Origin` 时解析为 http/https 并把 host[:port] 与 Host 头比较，不等、非 http(s) 或不可解析即拒绝；无 `Origin` 且非 cross-site 时放行旧客户端。
- `Origin: null` 例外：普通请求仅在 `Sec-Fetch-Site: same-origin` 时放行（Chromium 在 no-referrer 页面做同源表单 POST）；配对 POST（`is_cross_site_pair`）在不显式为 cross-site 时放行 `Origin: null`（WebKit 在 no-referrer 表单下不带 Sec-Fetch 元数据），配对本身仍要求一次性 token 或访问码。
- 已配对请求的跨站拒绝作用于 WebSocket 握手（不享受任何豁免）与非导航请求（`403`）；跨站顶层文档导航放行，因为从聊天 App 或扫码器打开站点是正常入口。
- 宿主侧配置路由门禁（`runConfigGate`）：仅回环对端；Host 必须是回环主机且端口等于 DSH 端口；`Sec-Fetch-Site` 若存在必须为 `same-origin`；`Origin` 必须精确等于 `proto//host`；写请求必须有 `Origin` 或 `Sec-Fetch-Site: same-origin`；必须带 `x-dsh-remote-control: 1`；写请求的 `Content-Type` 必须是 `application/json`。
- 旧宿主路由的写操作（`refresh`、`revoke`、`device-panel`、`keep-awake`、`/__remote_ui__/dirs`）要求 `x-dsh-remote-control: 1`；`status`、`admin`、`doctor` 是只读 GET；这些旧路由不重复 Host/Origin 校验，远程可达性由内核白名单决定，直接写入仍靠 DSH 网页服务只监听回环以及 DSH 0.3+ 对 `auth: 'anonymous'` 路由的 Host/Origin 信任检查。
- `/status` 返回访问码与带 token 的配对链接；它的使用与转发限制见「安全不变量与防错清单」的凭证不回显一条。`url.txt` 不含访问码与 token，但含入口地址。

### 配置模型（single-writer）

- 唯一生效配置：默认是 `$DSH_HOME/remote-control/config.json`；`$DSH_HOME` 对内核只读而回退目录可写时，首次启动把有效的 home 配置按字节复制为 `DSH_REMOTE_DATA_DIR/.runtime/config.json` 并改用该副本。
- 只读 home 的配置选择（`resolve_effective_config_path`）：回退目录已有配置则用它；否则 `seed_source` 先读 `<home>/remote-control/config.json`，缺失时再读 home 根的旧 `remote-control-config.json`，取到有效文档就按字节种入副本；两处都缺失则在回退目录新建；取到的文档无效则不复制，留在只读 home 上进安全模式以便修复原文件；home 原文件永不被修改。
- 单一 base 目录：配置、状态、`url.txt`、`keep-awake.json` 与 `backups/` 全在一个目录里，文件名不带插件前缀；换目录时整套一起换。`core/src/paths.rs` 是这些路径的唯一出处，其它模块不拼文件名。
- 数据目录回退：home 写探测失败时依次尝试 `DSH_REMOTE_DATA_DIR/.runtime` 与当前用户私有的应用数据目录（Unix `<tmp>/dsh-remote-control-<euid>`；Windows `%LOCALAPPDATA%\dsh-remote-control`）；每一层都要先通过「真实目录、不是符号链接/联结、属于本用户、group/other 不可写」的判定，未通过就不用它也不从那里导入。旧版共享临时目录不再参与——字符串标记只能区分良性 profile，不能证明状态由本用户写入。Windows 侧不解析 ACL：只判「是目录、不是符号链接/联结」，隔离来自 `%LOCALAPPDATA%` 按用户划分这一事实，因此 `%TEMP%` 被重定向到共享路径不再构成风险；路径本身来自进程环境（`DSH_HOME`、`DSH_REMOTE_DATA_DIR`、`LOCALAPPDATA`），能控制这些变量的人已能控制本进程，不构成新的信任面。状态文件如何取舍见 [CONFIG · 状态与生成文件](CONFIG.md#状态与生成文件)。
- 旧布局迁移：解析 base 时、任何读取之前，把各层里的 `remote-control-*` 旧文件搬进 base；旧 config/state 的原字节先复制到 `backups/pre-layout-<ts>/`，供降级恢复。冲突不覆盖，失败保留原样并记 stderr，重复启动不再移动任何文件。
- 面板、本机管理 API 与手改编辑同一份生效文件；状态接口的 `configPath` 是唯一权威路径。
- 运行时快照 `RuntimeConfig { config, public_entries, active_revision, active_raw_bytes }` 一次整体替换（`install_runtime` 由 config 派生 public entries），请求只读快照，不会出现新配置配旧公网入口。
- 启动只允许三类写：首次创建文件；`accessCodeEnabled=true` 且配置可写时为空访问码生成新的随机访问码；采纳只读 home 场景的 keep-awake 覆盖（仅可写时，采纳后删除覆盖文件）；已存在的有效文件不因其它理由重写，无效文件绝不触碰，端口回退绝不回写。
- 配置生效方式分三类，字段级分类的唯一权威是 [CONFIG.md 生效方式](CONFIG.md#生效方式)，本文只固定三类机制：
- live 类：内核写盘成功且无重启字段差异时，校验磁盘 revision 后 `install_runtime` 换快照，不重启、不断连。
- 重启类：面板保存允许改动的重启字段出现差异时不换快照，返回 `restartRequired`，由 relay 串行重启内核。
- 仅手改类（含面板/API 只读字段）：先写盘再由 `POST /config/apply` 读盘校验，无重启差异时实时换快照，有重启差异时只要求重启。
- 写入事务 `commit_patch`：以磁盘原始 JSON 字节为基，只 patch 指定字段，保留未知键，写前 CAS（当前磁盘字节必须等于读取时的原始字节，否则 `StoreError::Conflict`，返回 `409 config-conflict`），写 `backups/config-<YYYYMMDD-HHMMSS>.json` 备份，原子替换，读回逐字节校验，失败恢复原字节；无语义变化的 patch 是字节幂等 no-op；文件缺失时从 `active_raw_bytes` 用 create-new 重建；备份保留策略、副本命名与路径以 [CONFIG.md 生成文件](CONFIG.md#生成文件) 为准。所有派生副本的目录都取自本次解析出的 base，不由生效配置文件的路径决定——迁移失败时生效文件可能仍是 home 根上的旧文档，那条路径不许把备份、损坏副本或 `pre-layout` 快照带到 base 之外。
- 未知键保留是写入前置条件：构建新文档后做 round-trip 校验并比较修改前后的未知键值，不一致就拒绝写入；旧别名 `hkTunnelScript`、`hkTunnelPwsh` 读取兼容，首次任何写回折叠为规范键。
- 文档规范化只发生在真实写入时：`commit_patch` 的任何有语义变化的写回都输出 `{version:1, updatedAt, config:{…}}` 嵌套、无 BOM、旧别名已折叠的文档；`canonicalize_for_apply` 只在生效配置可写、本次 apply 确有语义差异且通过确认后才执行（保留备份）。`in-sync` 状态下的 apply 与无语义变化的保存都是字节幂等 no-op，不迁移文档；只读 home 永不迁移。
- 解析宽松、写入严格：读时去一个 BOM，要求根为对象、`config` 若存在必须为对象，严格类型反序列化（类型错即整份无效），再 `normalize()`；`parseError` 经 `clean_json_error` 去掉行列后缀与回显值，避免把错误位置上的敏感值泄露出去。
- `upstream` 的 `DSH_REMOTE_UPSTREAM` 回退只作为运行时有效值（`upstreamSource` 为 `config`、`env` 或 `default`），永不写回文件。
- 影响类确认（`required_confirmations`）按「合并后配置对比运行快照」判定，覆盖面板保存、`/config/apply` 与 `/access-code`（只要磁盘上存在待生效的影响字段，访问码写入同样要求确认）：切换 `lanAccess`/`bind`、改 `port` 或 `enabled`、`allowPublicAccessCode` 由 false 变 true、`accessCodeEnabled` 由 true 变 false、`deviceMaxAgeDays` 调小；缺确认返回 `400 confirmation-required` 与字段列表。
- 手改后 apply：先做 `validate_effective`，再比较 `pendingFields`（全部字段的规范化比较，只读覆盖生效时忽略 `keepAwake`）；为空即返回 `changed:false` 的 no-op，早于任何写入与规范化；非空才要求确认，并在可写时补生成空访问码或规范化旧文档；有重启字段差异时全有或全无，只返回 `restartRequired`，不提前应用任何 live 字段；否则校验磁盘 revision 后换快照，并把 `keepAwake` 变化交给 `reconcile_lease`。
- 安全模式（整份配置无效，`invalid_mode`）：只启动管理监听器；不监听远程、不起隧道、不生成也不显示访问码、不申请 keep-awake、不写配置与状态文件（`/refresh` 只在内存轮换 token，不落盘）；尽力把损坏原文原样另存为 `backups/config.corrupt-<stamp>.json` 参考副本（不覆盖已有文件，写进本次 base 的 `backups/`；Unix 仅 0600 权限，不设只读属性，不参与启动、不被内核读取或改写；该目录不可写时可能不生成，副本路径只写 stderr 日志，不进 `/status` 与 ConfigView）。
- 安全模式下修复文件后必须重启内核才能离开安全模式：`restart_for_safe_mode` 把 `enabled` 追加为重启字段，即使修复后的配置等于默认值也触发重启。
- 锁顺序固定为 `power.inner → config_lock → runtime(RwLock)`；配置写、keep-awake 写以及 `/refresh`、`/revoke`、`/device-panel` 在 `config_lock` 下串行，`GET /config` 与 `/status` 也取锁读快照与磁盘摘要；配对 token 本身的读写由 `state` 互斥锁保护。
- `writable` 是缓存值：`POST /config` 与 `POST /access-code` 在缓存为 false 时会重新探测，写失败路径也会重探测，目录权限修复后无需重启内核即可恢复；`POST /config/apply` 直接使用缓存的 `writable` 判断，不主动重探测。

### 配置回滚缓存（Node 侧）

- Node 只保存不透明字节：`lastAppliedBytes` 与 `lastAppliedRevision`，不解析配置内容。
- 可信缓存三条件同时成立才写入缓存：`view.state === 'in-sync'` 且 `view.revision === view.activeRevision`；`configFilePath` 非空且 `activeRevision` 为 `sha256:<64 位十六进制>`；磁盘字节的 SHA-256 等于 `activeRevision`。
- 任一条件不满足即清空缓存；`external-change` 视图默认不入缓存，只有重启前读取（`allowPending`）时允许保留旧字节。
- keep-awake 写回若磁盘上仍有其它待生效字段，内核不推进 `activeRevision`，避免回滚缓存吸收未确认的外部修改。
- 重启失败处理：保存被拒副本 `backups/config.rejected-<stamp>.json`（UTC 时间戳，与内核备份同一命名）；只有缓存存在、`lastAppliedRevision === expectedAppliedRevision` 且字节哈希吻合时，才原子写回缓存字节并再次重启内核。
- 失败结果分级：写回并重启成功返回 `restart-failed` 且 `rolledBack:true`；没有可信缓存则先重试启动一次，仍失败才保存被拒副本并返回 `rolledBack:false`；缓存不可信时不改盘，保存被拒副本后返回 `rolledBack:false, reason:'cache-unverified'`；写回或回滚重启失败返回 `rollback-failed`（500）。
- `POST /config/apply` 兼作恢复入口：内核处于失败态（`coreFailed`）时从当前磁盘配置重新拉起一代内核；配置文件仍然无效则返回 `recovery-failed`。自动重建预算耗尽后，这条手动入口能在不重启 DSH 的前提下恢复；重启 DSH 或 reload 插件同样会重建内核并清零预算。
- 配置写与重启在 Node 侧串行化：写锁、`configOpActive`、单一 lifecycle 队列；重启窗口内请求返回 `503 core-restarting` 与 `retry-after: 1`。

### 保持唤醒边界

- 只实现 Windows：内核进程自己持有 Power Request（`PowerCreateRequest` + `PowerSetRequest`：`SystemRequired` 与 `ExecutionRequired`），不申请 `Display`，不修改电源计划，不需要管理员权限，不装服务或驱动。
- 租约是 OS 句柄上的请求计数：Drop 时按实际设置过的请求类型逐一 `PowerClearRequest` 再关闭句柄；进程被杀时句柄由系统关闭，请求随之释放。
- `active` 只是内核的记录（已申请且未释放），不代表系统未撤销；`enabled` 是持久化意图；`supported` 表示平台能力。
- 切换顺序是先动电源请求再持久化意图；持久化失败回滚请求状态（关→重新申请，开→释放新请求），回滚失败写入 `error`；重复当前状态是幂等空操作，无 OS 调用、无写入。
- 启动时仅在 `enabled && running && keepAwake && !invalid_mode` 下 `acquire_startup`，失败只记录 `error`，不阻塞启动、不写配置。
- 开关持久化只在配置写入返回 `ReadOnly` 或 `WriteFailed` 时改成写数据目录的 `keep-awake.json`；`Invalid`、`Missing`、`Semantic`、`Conflict` 直接返回错误，不写覆盖文件。
- 启动时配置只要可写就采纳覆盖值并删除覆盖文件（配置值已等于覆盖值时只删除、不写配置），实际写回 `keepAwake` 成功后也删除覆盖文件；配置仍只读时覆盖值在内存生效且覆盖文件保留。
- 通过 apply 或 `/config` 让 `keepAwake` 变化时由 `reconcile_lease` 对齐租约，不写盘。
- 只防闲置睡眠：不拦截用户主动睡眠、合盖、低电量或过热保护、系统更新重启；Modern Standby 电池供电下请求可能被系统撤销，撤销后需重新开关或重启 DSH；屏幕照常按系统设置熄灭；非 Windows 平台 `supported=false`，仅开启（`enabled:true`）返回 `501 keep-awake-unsupported`，关闭或重复关闭走幂等成功。

### 请求与代理边界

- 请求体整块缓冲后再转发（上限见 [CONFIG.md 契约常量](CONFIG.md#契约常量)），超限 `413`；响应流式透传（SSE 与令牌流不被缓冲）；上游连接超时 10 秒。
- 每次上游尝试使用独立的新回环 TCP 连接，不做连接池；HTTP/1.1 连接在丢弃响应体后不可复用，401 重试因此必须新建连接。
- 上游只支持 `http`：`parse_upstream` 校验 scheme 并默认端口 80；它不强制 host 是回环——定位与默认值都是本机 `http://127.0.0.1:<DSH 端口>` 上游，手改 `upstream` 属于受信任配置。
- 401 重试只针对导航请求且只重试一次：首次 401 时把登录页最多缓冲 1 MiB 作为回退，强制取新票据并新建连接重发；重试链路任何连接、握手或发送失败都返回缓存的登录页，否则返回 `502` 上游不可用错误页。
- PDF 预览特判：仅对路径以 `/dsh-client-ui-sidebar-documentpreview/client.pdf.js` 结尾且状态 200 的响应，去除上游请求的 `Accept-Encoding`，最多缓冲 64 MiB；缓冲超限时返回 `502` 错误页（`PdfPreviewReadFailed`），不是原样返回；响应体为合法 UTF-8 且包含精确阈值表达式时，用 `text.replace` 替换该表达式的每一处出现（其它 16,777,216 常量不动）；非 UTF-8 或无该表达式（未来 DSH 改版）原样返回缓冲字节；替换成功后修正 `Content-Length`。
- WebSocket：握手前执行与 HTTP 相同的鉴权与同源检查，且不享受文档导航的跨站豁免（跨站握手一律 `403`）；握手头重写后发往上游；上游连接、写请求、读响应头失败返回 `502` 纯文本 `Bad Gateway`（不是错误页）；上游非 101 时把状态与响应体作为普通 HTTP 返回，让浏览器干净失败；101 后用 `copy_bidirectional` 原样双向转发。
- 转发头卫生（HTTP 与 WebSocket）：剥离 `connection`、`keep-alive`、`proxy-authenticate`、`proxy-authorization`、`proxy-connection`、`te`、`trailer`、`transfer-encoding`、`upgrade`；`Host` 恒为上游 host；若原请求带 `Origin` 则改写为上游 origin；`Referer` 一律剥离；`Cookie` 用原始整条值透传。
- Location 改写防仿冒：仅当值以 `upstream.origin` 开头且紧跟结尾、`/`、`?` 或 `#` 时才重写为 `http://<请求 Host>`；`X-Forwarded-Proto` 首值为 `https` 时把重写结果提升为 `https://`；形似 origin 的前缀（更长端口、更长主机名）与其他站点一律不改。
- HTTP 代理的上游连接、握手或发送失败返回 `502` 错误页；错误页与配对页按 `Accept-Language` 的 q 值协商中文或英文，未提供、格式错误或非支持语言回退英文。
- 错误页的动作链接只接受以 `/` 开头且不以 `//` 开头的同源可见 ASCII 路径，并拒绝反斜杠 `\`。

### DSH 版本兼容性

- `package.json` 不写 `engines.dsh`，也不写任何 `@deepseek-ai/dsh*` peer 依赖：DSH 0.3/0.4 的兼容性检查只读这两处，缺省即不会把插件判为不兼容。
- `inject` 只声明 `webServer`；`connection` 经 `readService`（`ctx[name]` 或 `ctx.get`）懒读取，`logger` 与 `ctx.on` 按存在与否直接探测；读不到就降级、不抛异常。
- 双票据通道：`webserver/entry-url` 监听只要存在 `ctx.on` 就总是注册，从事件参数 `entries`（优先）或 `baseUrl` 中取第一个带 `token` 的 URL，并在下一 tick 再扫一次以避开监听器注册顺序。
- 票据解析优先 `connection.authenticatedUrl(origin)`（DSH 0.2.x），拿不到再回退事件 URL（DSH 0.3.x / 0.4.x）；等待票据最长约 1.8 秒，两者都没有时票据回调返回 `500`，内核按无票据处理。
- 路由鉴权自适应：旧宿主路由（`status`、`admin`、`refresh`、`revoke`、`device-panel`、`keep-awake`、`doctor`、`/__remote_ui__/dirs`）显式声明 `auth: 'anonymous'`；DSH 0.3 起未声明默认 `required` 且附带 Host/Origin 信任检查，旧版忽略该字段，门禁由插件处理器自己完成。
- 配置路由（`/config`、`/config/apply`、`/access-code`）声明 `auth: 'required'`，并在处理器内重复回环、Host、Origin、Sec-Fetch-Site、CSRF 与 Content-Type 检查，为不执行路由准入的旧版 DSH 兜底；未登录由 DSH 返回 `401`/`403`。
- 客户端清单 `dsh.client` 声明 `platform: 'web'`、`immediately: true`、`inject: ['@deepseek-ai/dsh-client-ui-plugin-manager']`、`external: ['react', '@deepseek-ai/dsh-client-ui-primitives']`；0.3 用模块表提供，0.2.x 的静态表已有 `react`，多余声明被忽略。
- 设置面板用 `slots.inject` / `ctx.slots.register` 注册到 `settings.section` 与 `plugins.bundle.config`，标签为函数型 thunk；宿主 `Button`、`Modal`、`Tag`、`StateDot`、`Switch` 等取不到时退回内置轻量组件与样式，面板仍可打开。
- 失败不拖垮 DSH：除拿不到 `webServer` 会抛错外，内核缺失、启动失败、超时只记录到 `coreError` 与 `/status`，设置面板与诊断仍可打开查看原因。
- 边界：若未来 DSH 移除 `webServer` 或公开的 `register` 形式，宿主侧必须跟进；其余小版本更新不应导致插件拒绝加载。

### 浏览器兼容层与 PDF 画布预算

#### 旧浏览器内核的预览兼容

- 旧 WebView（例如部分华为设备的 ArkWeb）有两个缺口：缺少 PDF 预览（pdf.js 6.x，运行在 module Worker）用到的标准内置 API（`Map`/`WeakMap` 的 `getOrInsert*`、`Math.sumPrecise`、`RegExp.escape`、`Promise.try`、`Promise.withResolvers`、`Uint8Array` 的 base64/hex 编解码等）；`dsh-resource:` 这类非特殊 scheme 解析不出 `hostname`。
- `client.js` 顶层 IIFE `installDshRemoteControlBrowserCompat` 在 `window.__ModuleLoader__.load` 之前执行，只做特性探测与补丁，不改 DSH 宿主、不注入页面脚本。
- 仅缺才装：`define()` 发现目标已是函数就跳过，已存在的原生实现一个都不覆盖；现代浏览器不安装任何 API polyfill、不包装 Worker、不改 URL，唯一无条件写入的是 PDF 画布预算的两个全局量（仅未定义时，见后文）。
- `installDshLegacyApis(g)` 保持源码自包含：`installDshWorkerCompat` 用 `installDshLegacyApis.toString()` 生成 Worker 前导源码，只有主线程确实补装过 API 时才包装 Worker。
- Worker 包装只拦截 `blob:` 且 `{type:'module'}` 的脚本：同步 XHR 读出 blob 源码，前置 `(installDshLegacyApis)(self)` 生成新 blob URL 再构造原生 Worker，保留 options 与原型链，60 秒后回收临时 URL；classic Worker 与其它 Worker 不处理。
- `installDshUrlCompat` 只在 `new URL('dsh-resource://file/probe').hostname === ''` 时包装 `hostname` getter，仅对 `dsh-resource://` 且原生值为空时返回 authority，其它 URL 与属性保持原生行为。
- 兼容层对同一全局幂等，内核升级后自动退回原生实现，无需移除；真机 ArkWeb 的最终效果仍需在对应设备上验收。
- 该模块在远程页面也会被加载（插件以顶层脚本下发），这是兼容层能在远程设备生效的原因；本机页面（`dsh-app:` 协议或回环主机名）直接注册设置面板，远程页面先装宿主目录选择器覆盖实现（`remote.directoryPicker.pick`），再经 `/__remote_control__/whoami` 确认 `panelAccess` 后才注册同一面板，否则保持 DSH 原样。
- 面板里「当前设备」那一行只显示标记，不给面板开关与移除按钮：远程把自己关在门外后，唯一恢复入口是本机，而远程操作者可能正好不在电脑旁。这条是界面约束而非服务端规则——面板的写操作经代理到达宿主，内核无法从请求里识别调用设备。

#### PDF 画布预算与前端依赖

- DSH 的 PDF 预览把每页画布面积上限写死为 16,777,216 像素（iOS 18 之前的 WebKit 上限），3x 屏幕放大到约 145% 以上就会按该上限渲染再被拉伸。
- 代理侧把 document-preview chunk 中精确表达式 `Math.sqrt(16777216 / (viewport.width * viewport.height))` 的每一处出现替换为读取 `globalThis.__DSH_PDF_MAX_AREA__`（回退 16,777,216）与 `globalThis.__DSH_PDF_MAX_DIM__`（回退 4096）的预算表达式；同一 chunk 里的其它 16,777,216 常量不动；响应体不是合法 UTF-8 时不改。
- 浏览器侧 `installPdfCanvasBudget` 设置全局预算：iOS（UA 含 iPhone/iPad/iPod）且主版本 < 18 保持 16,777,216；其余情况 67,108,864；单边上限 8192；只在全局未定义时写入。
- 无新增前端依赖：`package.json` 运行时依赖只有 `qrcode`，`ws` 仅在 devDependencies 供测试；不引入前端 npm 包。
- 设置面板复用 DSH 宿主组件并在缺失时退回内置样式；配对页、错误页、本机管理页是内联 JS/CSS；二维码由 `qrcode` 在本地生成；页面不加载外部 CDN；插件无遥测，除用户配置的隧道与本机诊断探测外不发起外部网络请求。

### 隧道监督脚本契约

- 内核只以 `-ParentPid <内核 PID>` 调用脚本：Windows 为 `pwsh -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File <script> -ParentPid <pid>`；Unix 直接执行可执行脚本，不可执行时回退 `/bin/bash`（不存在用 `/bin/sh`），显式配置了存在的 PowerShell 时改走 PowerShell。
- PowerShell 路径解析顺序：配置 `pwsh`（主通道为 `tunnelPwsh`）→ 环境变量 `DSH_REMOTE_PWSH` → `pwsh.exe`；环境变量回退只在 Windows 实际生效，Unix 仅在显式配置了存在的 PowerShell 路径时才走 PowerShell，否则直接执行脚本。
- 内核向脚本注入 `DSH_REMOTE_EFFECTIVE_PORT`（实际监听端口）与 `DSH_REMOTE_CONFIG_PATH`（实际生效配置文件路径）；脚本必须优先读取它们，端口回退不改写 `config.port`。
- 子进程 stdin/stdout/stderr 全部接到 null（Windows 另加 `CREATE_NO_WINDOW`）；脚本日志写在脚本同目录的 `logs/`，该目录必须对运行 DSH 的用户可写。
- 脚本负责常驻并自行重连；内核每 3 秒检查一次，子进程退出即重拉并记录 `lastExit`、`spawnCount`、`lastError`；脚本文件不存在只记 `lastError`。
- Windows 脚本要求 PowerShell 7（`#requires -Version 7.0`），Linux 脚本用 bash；父进程看护与进程树回收由示例脚本与内核共同完成：Unix 子进程自成进程组（`setpgid`），回收先 `SIGTERM` 进程组、约 1 秒后 `SIGKILL`；Windows 用 `taskkill /PID <pid> /T /F`。
- 主通道 `tunnelScript`（名为 `primary`）与 `tunnels` 列表中的每项各自独立监督、独立重启、退出时统一回收；远程监听器未运行（`enabled=false` 或安全模式）时不拉起监督器。
- `tunnel.active` 与 `tunnels[].active` 只表示监督脚本进程存活（`current_pid != 0`），不代表 SSH 或 cloudflared 已连通；Tailscale Funnel 与 Cloudflare 用 token 的服务不由插件托管，其连通性用 `/doctor` 的公网入口探测判断。
- 契约不限于 SSH：任何遵守上述参数、环境变量与生命周期约定的脚本都可填入配置。

### 安全不变量与防错清单

- `core/src/main.rs` 的 `mod auth;` 必须保持在模块列表最后：在 rust-lld 与 `x86_64-pc-windows-gnu` 下提前声明会生成在 `main` 之前以 `STATUS_ACCESS_VIOLATION` 崩溃的二进制；调整模块顺序后 `cargo test` 通过不算数，必须实际启动一次 release 内核。
- 内核 stdout 只允许 ready 那一行 JSON，且必须在所有启动事务与 `activeRevision` 定稿之后输出：relay 用首行判定就绪并立即抓取回滚缓存。
- 锁顺序固定 `power.inner → config_lock → runtime(RwLock)`：`set_keep_awake_with` 持 `power.inner` 时回调 `persist_keep_awake` 取 `config_lock`，任何反向获取都会死锁。
- 每次内核启停或重启递增 `generation`，旧代子进程的 stdout、exit、error 事件被丢弃；`disposed` 之后所有异步续作直接返回，dispose 时取消等待中的锁与启动，防止旧代写状态或留下孤儿进程。
- 只有可信缓存才可回滚：缓存必须来自 in-sync 且磁盘哈希等于 `activeRevision` 的读取，回滚前还须 `lastAppliedRevision === expectedAppliedRevision` 且字节哈希吻合；否则只保留 rejected 副本，不改磁盘。
- 安全模式零派生写：`invalid_mode` 下不写配置、不写状态文件（`/refresh` 的内存 token 轮换不落盘）、不生成访问码、不监听远程、不起隧道、不申请电源请求，只尽力写一份损坏原文的参考副本（不设只读属性，配置目录与可写数据目录都不可写时可能不生成）。
- 凭证不回显：`ConfigView` 只返回 `accessCode` 的元数据（是否配置、长度、格式），不返回值；`parseError` 剥离回显值；日志不打印访问码、token、secret；`/status` 与配对链接只在本机管理页与远程管理面板内使用，不得转发、不得进日志或文档（载荷事实见 [CONFIG · 本机管理接口](CONFIG.md#本机管理接口)）。
- `cordis.patch.yml` 插入项的 `name` 必须是裸包名 `dsh-remote-control`。
- `package.json` 的 dependencies 只有 `qrcode`；不写 `engines.dsh`（仅保留 `engines.node`）；不写任何 `@deepseek-ai/dsh*` peer 依赖。
- `client.js` 是单文件直接下发：兼容 IIFE 必须位于 `window.__ModuleLoader__.load` 之前，`installDshLegacyApis` 必须保持源码自包含以供 `.toString()` 注入 module Worker。
- 宿主路由的两种鉴权姿态不可混用：旧宿主路由 `auth: 'anonymous'` 加各自处理器门禁；配置路由 `auth: 'required'` 加回环、Host、Origin、Sec-Fetch、CSRF 自检。这些门禁对内核代理请求恒真，只防直接跨站写入，面板开关判定只在核心里做。
- 远程监听器上的 `/__remote_control__/*` 只开放配对页、`/pair`、`/whoami` 与 `panelAccess` 为真设备的固定白名单，其余（含 `/admin` 与任何 WebSocket 升级）404；白名单 `PANEL_PATHS` 是唯一扩展点，新增远程管理路由必须同时加进它并补用例。需要远程设备访问的其它宿主能力仍放在 `/__remote_ui__/` 并自带 `x-dsh-remote-control: 1` 门禁。
- 面板开关既不是安全边界也不是装饰：不得把 `status` / `doctor` 挪出 `PANEL_PATHS`，不得放开成所有人可读的只读面板，也不得把判定下放到 relay 或 `client.js`；白名单外一律 404 是为了不暴露接口是否存在，不是更强的隔离。同样不得为精简删掉面板时间戳（`panelAccessUpdatedAt`）、合并平手不授予、写盘失败 503，以及删除墓碑 `revoked` 与合并时按墓碑时间戳丢弃更早记录。
- 配置写入必须经 `commit_patch`（CAS、备份、原子替换、读回校验）并持有 `config_lock`；keep-awake 只 patch `keepAwake`，读不了或解析不了的配置绝不覆盖。
- Node 不解析配置内容，只做 revision 与哈希校验以及字节级复制回滚；字段级合并逻辑只存在于内核。
- 上游必须是 `http` scheme；`DSH_REMOTE_UPSTREAM` 只作运行时回退，不写盘。
- 异常响应约定：`/status` 与 `/doctor` 在内核不可达时返回 `503 rust-core-unavailable`；内核存活但 `running:false`（`enabled=false`、端口绑定失败或安全模式）时 `/status` 返回 `200` 且 `running:false`，`/doctor` 返回 `200` 且只含 `remote.stopped` 一项；配置路由内核不可达返回 `503 core-unavailable`，重启窗口返回 `503 core-restarting`，旧内核 `404`/`405` 映射为 `501 unsupported-config-api`。
- 设备会话凭据只以哈希落盘；`state.json` 与 `config.json` 含访问码，不得提交或写入文档示例。

## 4. 已知限制与设计取舍

- 平台：只提供 Windows x64 与 Linux x64 预编译内核（Linux glibc ≥ 2.34，musl 需自建）；macOS 未实测，Unix 代码路径与 Linux 相同；其它架构需从源码构建。
- 上游只支持 `http`，不接 HTTPS 上游；不把上游 host 限制为回环（定位为本机受信上游）。
- 内存：请求体整块缓冲（上限见 [CONFIG.md 契约常量](CONFIG.md#契约常量)），PDF chunk 最多 64 MiB，登录页最多 1 MiB；大并发请求会占用内存。
- 无连接池：每个请求新建一条回环 TCP 连接，单用户场景足够，不适合高并发。
- 单实例、单用户：访问码锁定表、票据缓存、写锁都在单个内核或 Node 进程内存中，重启即清；没有跨进程协调，只靠文件 CAS 检出并发写冲突。
- Cookie 透传：设备 Cookie `dsh_rc_device` 随整条 Cookie 头转发给上游；它只是插件自用的凭据，但实现并未把它剥离。
- 设备过期清理只在启动时执行；访问码锁定只在内存；`logLevel` 当前预留不生效。
- 配对页与错误页中英双语（按 `Accept-Language` q 值协商，未提供或非支持语言回退英文）；设置面板随 DSH 语言切换中英；本机管理页 `/__remote_control__/admin` 仅中文。
- 隧道监督状态只代表监督进程存活；Tailscale Funnel、Cloudflare 用 token 的入口要靠 `/doctor` 端到端探测；`tunnel.active` 在未配置主隧道时为 `false` 属正常。
- 保持唤醒仅 Windows、默认关闭，只防闲置睡眠（见「保持唤醒边界」）。
- 未发布 npm 包，也无自动更新机制；升级靠拉取新源码或 Release 并重启 DSH。
- 不支持 `/subpath` 子路径部署：Cookie 的 `Path` 为 `/`，管理页与配对路径按根路径设计。
