# core/ — Rust 内核模块手册

Rust 内核（`dsh-remote-core`）是远程控制唯一的监听、鉴权与代理进程；本页只做文件索引、数据流摘要、测试分布与改动路由。
设计原因与不变量只在 [ARCHITECTURE.md](../docs/ARCHITECTURE.md)；字段、默认值、状态文件与管理接口只在 [CONFIG.md](../docs/CONFIG.md)。

- 入口：[src/main.rs](src/main.rs) 是唯一装配点，声明全部模块并持有共享 `App`；没有 `lib.rs`，跨模块共享靠 `main.rs` 的 `pub(crate)` 项与 `crate::App`。
- 输入：由 Node wrapper（[relay.js](../relay.js)）spawn；配置来自 `$DSH_HOME/remote-control/config.json`，行为参数来自环境变量（`DSH_REMOTE_UPSTREAM`、`DSH_REMOTE_TICKET_URL`、`DSH_REMOTE_TICKET_SECRET`、`DSH_REMOTE_ADMIN_SECRET`、`DSH_REMOTE_PARENT_PID`、`DSH_REMOTE_DATA_DIR` 等）。
- 输出：stdout 唯一一行 ready JSON（`ready`、`adminPort`、`proxyPort`、`requestedPort`、`effectivePort`、`running`、`upstream`、`upstreamSource`、`tunnelManaged`）；诊断走 stderr；状态摘要写 `url.txt`。
- 外部 crate：`tokio`（运行时/网络/进程/信号）、`hyper` + `hyper-util` + `http` + `http-body-util` + `bytes`（HTTP/1.1 服务端与客户端）、`serde` + `serde_json`、`sha2` + `base64` + `rand`、`chrono`、`if-addrs`、`url`；Windows 专属 `windows-sys`，Unix 专属 `libc`。版本见 [Cargo.toml](Cargo.toml) 与 [Cargo.lock](Cargo.lock)。
- 工作约束（模块顺序、工具链、stdout、锁顺序、凭证等）见 [AGENTS.md](AGENTS.md)，本页不复述规则。

## 文件索引

### [src/main.rs](src/main.rs)
- 职责：模块装配；定义 `App`、共享类型 `Upstream`、`PublicEntry`、`AddrEntry`、`FailEntry` 与全局常量（`NS`、`DEVICE_COOKIE`、`MAX_PAIR_BODY`、`MAX_REQUEST_BODY`、`PIN_MAX_FAILURES`、`PIN_LOCK_WINDOW_MS`）。
- 启动事务：数据目录与配置路径解析、状态装载与合并、过期设备清理与配对 token 轮换、上游解析（失败退出码 2）、监听绑定与端口回退、隧道构造、启动 keep-awake、loopback admin listener（失败退出码 3）、状态文件、最后输出 ready JSON。
- 关键项：`App::runtime_snapshot`、`App::set_keep_awake`、`serve_listener`、`write_status_file`、`main`；`test_support::{temp_dir, test_app}` 供各模块测试复用。
- 依赖所有同级模块；`mod auth;` 固定最后声明（原因见 [AGENTS.md](AGENTS.md)）。
- 改动影响：启动顺序、ready JSON、退出码、状态文件；改后必须实际启动一次内核核对 stdout 只有一行 ready JSON。

### [src/config.rs](src/config.rs)
- 职责：配置/状态数据模型与无状态工具：`Config`、`TunnelConfig`、`Device`、`State`，默认常量 `DEFAULT_PORT`、`DEFAULT_DEVICE_MAX_AGE_DAYS`、`PAIR_TTL_MINUTES`。
- 关键项：`Config::normalize`、`Config::effective_upstream`、`normalize_public_label_key`、`normalize_public_base_url`；时间 `now_ms`/`iso_now`/`iso_from_ms`/`parse_iso_ms`；随机与摘要 `random_b64url`/`random_digits6`/`hash_secret`/`b64url_sha256`/`safe_equal`；原子写 `write_atomic`/`write_atomic_bytes`；keep-awake override（路径取自 `paths`）/`read_keep_awake_override`/`write_keep_awake_override`/`persist_keep_awake`（委托 `config_store`）。
- 被谁依赖：所有模块；仅 `persist_keep_awake` 反向依赖 `config_store`。
- 内嵌 `tests` 模块：归一化与别名、URL 规范化、哈希、keep-awake 持久化与 override 回退。
- 改动影响：字段/默认值/规范化规则变化同步 [CONFIG.md](../docs/CONFIG.md) 与 [ARCHITECTURE.md](../docs/ARCHITECTURE.md)；必跑本模块测试、`config_store`/`config_api` 测试与 [config-api.test.mjs](../test/config-api.test.mjs)。

### [src/config_store.rs](src/config_store.rs)
- 职责：配置单写者存储：宽松读取、严格校验写入、文档规范化与别名迁移、备份与 corrupt 副本、启动配置装载、字段比较/派生、净化视图、运行时快照安装。
- 关键类型：`ParseError`、`Doc`、`DiskKind`、`DiskRead`、`DocBase`、`StoreError`、`SemanticError`、`CommitResult`、`RuntimeConfig`、`StartupConfig`。
- 关键函数：`parse_doc_bytes`、`read_disk`、`revision_of`、`validate_effective`、`preserved_unknown_keys`、`commit_patch`、`canonicalize_for_apply`、`write_new_document`、`first_document_bytes`、`load_startup_config`、`save_corrupt_copy`、`list_backups`/`latest_backup`、`probe_writable`、`resolve_effective_config_path`、`runtime_snapshot`/`install_runtime`、`field_eq`/`changed_fields`/`pending_fields`/`restart_field_diff`/`lan_access`、`access_meta`/`config_state_summary`/`config_view`、`persist_keep_awake_standalone`。
- 关键常量：`MAX_CONFIG_BODY`、`MAX_BACKUPS`、`ALL_FIELDS`、`RESTART_FIELDS`、`EDITABLE_FIELDS`、`KNOWN_CONFIG_KEYS`、`ALIASES`。
- 依赖 `config`、`request`（`parse_upstream`、`build_public_entries`）与 `App`；被 `main`、`config_api`、`auth`、所有取 `runtime_snapshot` 的模块，以及 `power`（经 `config::persist_keep_awake` 间接）依赖。
- 测试：子模块 [src/config_store/tests.rs](src/config_store/tests.rs)。
- 改动影响：写事务、安全模式、别名/扁平文档迁移、字段派生或视图变化同步 [CONFIG.md](../docs/CONFIG.md) 与 [ARCHITECTURE.md](../docs/ARCHITECTURE.md)；必跑本模块测试、`config_api` 测试、[config-api.test.mjs](../test/config-api.test.mjs)、[panel-config.test.mjs](../test/panel-config.test.mjs)。

### [src/config_api.rs](src/config_api.rs)
- 职责：本机管理配置 API 的处理逻辑（由 `auth::handle_admin` 路由）：`GET /config`、`POST /config`、`POST /config/apply`、`POST /access-code`，以及 keep-awake 的配置持久化事务。
- 关键项：`api_error`、`get_config`、`post_config`、`post_config_apply`、`post_access_code`、`persist_keep_awake`；内部校验与确认集合 `validate_changes`、`required_confirmations`、`missing_confirms`、`restart_for_safe_mode`、`effective_after_write`。
- 写入轮廓：`config_lock` 内重读磁盘、校验 `baseRevision`、严格校验并只补丁请求字段、原子提交；仅当无重启字段差异且回读 revision 仍匹配时 `install_runtime`，否则不换快照、返回 `restartRequired`/`restartFields` 交 Node 重启。
- 依赖 `config_store`、`config`、`App`（含 `App.power.reconcile_lease`）；被 `auth::handle_admin` 与 `App::set_keep_awake` 依赖。
- 测试：子模块 [src/config_api/tests.rs](src/config_api/tests.rs)。
- 改动影响：路由契约、错误码、confirm 集合、视图字段变化同步 [CONFIG.md](../docs/CONFIG.md) 与 [ARCHITECTURE.md](../docs/ARCHITECTURE.md)；必跑本模块测试与 [config-api.test.mjs](../test/config-api.test.mjs)（含 `DSH_RC_REAL_CORE` 真实内核用例）、[panel-config.test.mjs](../test/panel-config.test.mjs)。

### [src/auth.rs](src/auth.rs)
- 职责：远程前门与本机 admin：配对 token/访问码登录（每 IP 失败计数与锁定）、设备 Cookie 认证与滑动续期、设备面板开关判定、DSH ticket 换取与缓存、`/__remote_control__/*` 路由分发、`/status` 视图、loopback admin API。
- 关键函数：`handle_remote_request`（全部远程请求唯一入口）、`handle_pair_route`、`handle_admin`、`authenticate`（返回设备 id 与 `panel_access`）、`panel_path_allowed`、`whoami_response`、`complete_pairing`、`parse_pair_body`、`pair_page_response`、`rotate_pair_token_and_save`、`revoke_device`、`set_device_panel`（返回 `PanelWrite`）、`locked_until`/`record_pin_failure`/`pin_failure_message`、`fetch_ticket_blocking`/`get_ticket`/`with_ticket`、`status_value`、`describe_user_agent`、`pair_url_for`/`lan_pair_url`。
- admin 路由：`GET /status`、`GET /config`、`POST /config`、`POST /config/apply`、`POST /access-code`、`POST /refresh`、`POST /revoke`、`POST /device-panel`、`POST /keep-awake`；全部要求 `x-dsh-core-secret`。请求体超限时 `/config`、`/config/apply`、`/access-code` 与 `/device-panel` 返回 413，`/revoke` 与 `/keep-awake` 返回 400 `bad-body`。
- 依赖 `config`、`request`、`pages`、`proxy`、`state`、`config_api`、`power` 与 `App.tunnels`（隧道状态）；被 `main::serve_listener` 依赖。
- 内嵌 `tests` 模块：`status_value` 字段与派生值、端口回退、访问码可用性组合、过期 token 轮换、安全模式不写状态、问题列表、UA 名称与 PIN 文案本地化。
- 改动影响：认证/配对/状态字段变化同步 [ARCHITECTURE.md](../docs/ARCHITECTURE.md) 与 [CONFIG.md](../docs/CONFIG.md)；必跑本模块测试、[rust-core.smoke.test.mjs](../test/rust-core.smoke.test.mjs)、[wrapper.smoke.test.mjs](../test/wrapper.smoke.test.mjs)。

### [src/request.rs](src/request.rs)
- 职责：无 I/O、不依赖 `App` 的请求分类与转发决策：响应构造助手、客户端 IP 与 loopback 判断、公共入口判定、跨站判定、导航/WebSocket 判定、Cookie/查询参数解析、上游解析、Cookie 刷新、转发头与 `Location` 改写、公开入口派生、PDF 预览 chunk 改写。
- 关键函数：`is_public_request`、`pair_page_options`、`is_cross_site`、`is_cross_site_pair`、`is_navigation`、`is_websocket_upgrade`、`client_ip`、`parse_cookie_header`、`query_param`、`parse_upstream`、`append_token`、`has_current_dsh_cookie`、`refresh_device_cookie`、`forwarded_headers`、`rewrite_location`、`rewrite_location_for_scheme`、`upstream_request_uri`、`token_valid`、`build_public_entries`、`patch_pdf_preview_chunk`。
- 关键项：`PairPageFlags`、`PDF_CHUNK_CAP`/`PDF_CHUNK_BUDGETED`、`json_response`/`text_response`/`html_response`/`redirect`/`server_error`。
- 依赖 `config`、`pages` 与 `main` 的共享类型；被 `auth`、`proxy`、`config_store`、`main` 依赖。
- 内嵌 `tests` 模块：跨站与配对跨站边界、公共入口三类判定、访问码开关、Cookie 属性、token 追加与有效性、上游仅 http 与默认端口、重定向改写、转发头剥离与替换、PDF chunk 改写。
- 改动影响：分类/转发规则变化同步 [ARCHITECTURE.md](../docs/ARCHITECTURE.md)；必跑本模块测试、[rust-core.smoke.test.mjs](../test/rust-core.smoke.test.mjs)、[wrapper.compat.test.mjs](../test/wrapper.compat.test.mjs)。

### [src/pages.rs](src/pages.rs)
- 职责：服务端渲染的配对页与错误页（中英双语、内联样式、把 URL hash 中的配对 token 以 POST 提交的脚本）；纯函数，无 I/O。
- 关键项：`escape_html`、`LANG_ZH`/`LANG_EN`、`negotiate_lang`、`PairMessage`、`PairPageOptions`、`pair_page`、`ErrorCode`、`error_page`。
- 依赖无外部模块；被 `auth`、`request`、`proxy` 依赖。
- 内嵌 `tests` 模块：转义、语言协商、各配对页变体（仅公共入口、访问码关闭、错误码/锁定）、错误页动作链接与样式。
- 改动影响：页面文案、语言或错误码变化同步 [ARCHITECTURE.md](../docs/ARCHITECTURE.md)（如涉契约）；必跑本模块测试与 [rust-core.smoke.test.mjs](../test/rust-core.smoke.test.mjs) 的公共入口页面断言。

### [src/proxy.rs](src/proxy.rs)
- 职责：HTTP 与 WebSocket 代理到 DSH 上游；HTTP 请求缓冲后经新 loopback 连接转发，响应流式直通；导航 401 时缓存登录页并用强制 ticket 重试一次；改写 `Location` 保留外部 scheme、把 `dsh-auth-*` 的 `SameSite=Strict` 放宽为 `Lax`、对导航与 `/api/` 滚动续期设备 Cookie；单条缓冲文档预览 chunk 改写 PDF canvas 预算；WebSocket 握手后按原始 TCP 双向转发。
- 关键项：`connect_upstream`、`proxy_http`、`proxy_ws`、`forwarded_ws_headers`、`read_http_head`、`header_map_from_lines`；上限常量 `MAX_PDF_CHUNK_BODY`、`MAX_SIGN_IN_PAGE`。
- 依赖 `request`、`pages`、`auth::with_ticket`、`App`；被 `auth::handle_remote_request` 依赖。
- 无内嵌单测；由 [rust-core.smoke.test.mjs](../test/rust-core.smoke.test.mjs) 覆盖（HTTP/SSE/WS、ticket 交换、Origin/Host 重写、跨站拒绝、Cookie 放宽）；可离线判定的转发与分类逻辑落在 `request.rs` 单测。
- 改动影响：代理行为或响应头改写同步 [ARCHITECTURE.md](../docs/ARCHITECTURE.md)；必跑 [rust-core.smoke.test.mjs](../test/rust-core.smoke.test.mjs) 与 [wrapper.compat.test.mjs](../test/wrapper.compat.test.mjs)。

### [src/paths.rs](src/paths.rs)
- 职责：本插件拥有的全部路径与旧布局迁移——base 目录选择（`<DSH_HOME>/remote-control` 0700 → `DSH_REMOTE_DATA_DIR/.runtime` → 每用户私有目录）、目录内固定文件名（`config.json`、`state.json`、`keep-awake.json`、`url.txt`、`backups/`）、旧名映射与一次性迁移。
- 关键项：`Paths`（`resolve`/`resolve_with`/`base`/`layer`/`config`/`state`/`keep_awake`/`url`）、`Layer`、`Layers`/`layers`、`state_layer_dirs`、`backup_name`/`corrupt_name`/`backup_stamp`、`probe_writable_dir`。
- 依赖 `state` 的目录信任判定（`trusted_dir_nofollow`、`trusted_home_dir`、`effective_uid`）与 `config` 的随机串；被 `main`、`state`、`config_store`、`power` 依赖。其它模块不得再拼这些文件名。
- 测试：子模块 [src/paths/tests.rs](src/paths/tests.rs)，含迁移幂等、冲突不覆盖、`pre-layout` 快照与三层回退。
- 改动影响：任何路径、文件名或迁移规则变化都必须同步 [CONFIG.md](../docs/CONFIG.md#状态与生成文件) 与 [UPGRADING.md](../docs/UPGRADING.md)，并重建两个内核。

### [src/state.rs](src/state.rs)
- 职责：目录与文件来源信任判定、状态装载/合并/原子保存、配对 token 轮换、本机地址发现与监听计划、空闲端口。
- 关键函数：`trusted_dir_nofollow`/`trusted_home_dir`/`dir_is_trusted`、`state_dir_is_trusted`、`load_state_at`、`merge_states`、`save_state_file`、`rotate_pair_token`、`is_private_v4`、`classify_address`、`discover_addresses`、`resolve_address_plan`、`free_port`。
- 依赖 `config`、`paths` 与 `App`；被 `main`、`auth` 依赖。
- 内嵌 `tests` 模块：目录/文件信任判定、候选枚举、合并与墓碑、回滚合并、写盘告警；真内核行为另由 [rust-core.smoke.test.mjs](../test/rust-core.smoke.test.mjs) 覆盖，地址发现经 `/status` 与面板/部署文档约束。
- 改动影响：数据目录回退、状态合并、地址发现变化同步 [CONFIG.md](../docs/CONFIG.md) 与 [ARCHITECTURE.md](../docs/ARCHITECTURE.md)（必要时含 [docs/01-lan-wifi.md](../docs/01-lan-wifi.md)、[docs/02-tailscale-funnel.md](../docs/02-tailscale-funnel.md)）；必跑 [rust-core.smoke.test.mjs](../test/rust-core.smoke.test.mjs)。

### [src/power.rs](src/power.rs)
- 职责：keep-awake：Windows 上用进程持有的 Power Request（`PowerRequestSystemRequired` + `PowerRequestExecutionRequired`，不请求显示常亮）；其他平台报告 unsupported；`PowerManager` 管理租约、错误与回滚。
- 关键项：`PowerManager`（`new`、`snapshot`、`acquire_startup`、`reconcile_lease`、`set_keep_awake_with`）、`PowerSnapshot`、`Backend`、`Lease`、`PowerError`、`status_json`。
- 行为：用户切换先动 OS 请求再经回调持久化，持久化失败回滚请求并报告；重复当前状态幂等；外部应用的配置经 `reconcile_lease` 对齐且不写盘；启动只申请不写配置。
- 依赖 `config`；被 `main`（`PowerManager`、`App::set_keep_awake`）与 `auth`（`/keep-awake`、`/status` 使用 `status_json`/`PowerError`）依赖；切换时的持久化回调由 `main` 传入 `config_api::persist_keep_awake`。
- 内嵌 `tests` 模块（伪后端）：幂等切换、获取失败不上报开启、持久化失败回滚、不支持平台不写盘、启动仅在已持久开启时申请；真实 OS 行为需人工验证。
- 改动影响：同步 [CONFIG.md](../docs/CONFIG.md)（`keepAwake` 与状态对象）与 [ARCHITECTURE.md](../docs/ARCHITECTURE.md)；必跑本模块测试、[config-api.test.mjs](../test/config-api.test.mjs)、[wrapper.smoke.test.mjs](../test/wrapper.smoke.test.mjs)。

### [src/tunnel.rs](src/tunnel.rs)
- 职责：隧道监督子进程管理：主 `tunnelScript` 与 `tunnels[]` 各一个 `TunnelManager`，约每 3 秒检查并在退出后重新拉起；向脚本传 `-ParentPid` 与 `DSH_REMOTE_EFFECTIVE_PORT`、`DSH_REMOTE_CONFIG_PATH`；Windows 隐藏窗口，Unix 默认直接执行脚本（显式配置且路径存在的 `pwsh` 时改走 PowerShell）并置于独立进程组；父进程消失时关闭全部隧道并退出。
- 关键项：`TunnelManager`（`new`、`configured`、`start`、`kill_now`、`status`）、`kill_pid_tree`、`watch_parent`。
- 依赖仅 `config::iso_now`；被 `main` 依赖，状态经 `auth::status_value` 暴露。
- 无内嵌单测；由 [rust-core.smoke.test.mjs](../test/rust-core.smoke.test.mjs) 的隧道监督器子进程与“随内核树一起退出”用例覆盖；监督脚本本体在 [examples/](../examples/README.md)。
- 改动影响：脚本参数或生命周期变化同步 [examples/README.md](../examples/README.md)、[docs/03-vps-ssh-nginx.md](../docs/03-vps-ssh-nginx.md)、[docs/04-cloudflare-tunnel.md](../docs/04-cloudflare-tunnel.md) 与 [CONFIG.md](../docs/CONFIG.md)；必跑 [rust-core.smoke.test.mjs](../test/rust-core.smoke.test.mjs)。

### [src/config_store/tests.rs](src/config_store/tests.rs)
- 职责：`config_store` 的 `#[cfg(test)] mod tests;` 子模块，只含测试与夹具（`temp_dir`、`write_doc`、`valid_doc` 等）。
- 覆盖主题：revision 计算与 BOM 处理、无效文档不覆盖并进入安全模式、结构错误与别名冲突、未知键保留与幂等无操作、扁平文档包装、备份滚动、缺失重建、启动创建/生成访问码/override 采纳、规范化字段派生、原子写与 Unix 0600、keep-awake override 回退、CAS 拒绝外部修改、可写数据目录 seed。
- 依赖 `super::*` 与 `config`；由 `npm run test:rust` 运行。

### [src/config_api/tests.rs](src/config_api/tests.rs)
- 职责：`config_api` 的 `#[cfg(test)] mod tests;` 子模块，借助 `test_support::test_app` 构造临时 `App`。
- 覆盖主题：`GET /config` 净化且无副作用、live 字段立即生效、访问码开关与缺失生成、端口/LAN 类的 confirm 与重启字段不换快照、白名单与校验错误、冲突/非法/缺失重建、`/access-code` 更新且不回显、keep-awake 事务保留待应用字段并在非法配置时回滚、并发写与 keep-awake、只读目录真实探测与恢复、安全模式修复后要求重启、语义校验覆盖全部写路径、confirm 覆盖所有待应用影响字段、只读空访问码保持为空。
- 依赖 `super::*`、`crate::auth::status_value`、`test_support`；由 `npm run test:rust` 运行。

## 核心数据流摘要

- 远程请求：`serve_listener` → `handle_remote_request`（`NS` 配对页/配对 POST/已配对重定向 → `NS/whoami` → Cookie 认证与面板开关判定 → `NS` 控制面白名单（`PANEL_PATHS`）放行 → 跨站检查，GET/HEAD 文档导航豁免 → WebSocket 或 `proxy_http`）→ ticket 换取/透传上游。入口顺序与放宽条件见 [ARCHITECTURE.md](../docs/ARCHITECTURE.md)。
- 配对与 Cookie：配对 token 一次性有效（非空、未过期、常量时间比较），配对成功发放 `dsh_rc_device=<id>.<secret>`（HttpOnly、SameSite=Lax），设备表只存 secret 哈希，设备默认 `panel_access: false`，访问码按 IP 计失败并锁定 10 分钟窗口；公共入口默认拒绝访问码，可由配置放开。细节见 [ARCHITECTURE.md](../docs/ARCHITECTURE.md)。
- 配置写入与 apply：`GET /config` 加锁读、无副作用；`POST /config` 与 `POST /access-code` 走 baseRevision CAS、校验、补丁提交，仅在无重启字段差异时换运行时快照；`POST /config/apply` 让外部手改生效；失败重启的回滚字节由 Node relay 以 opaque 形式持有，内核不解析该缓存。契约见 [ARCHITECTURE.md](../docs/ARCHITECTURE.md) 与 [CONFIG.md](../docs/CONFIG.md)。
- 状态与数据目录回退：`paths::Paths::resolve` 先选定 base 目录（`<DSH_HOME>/remote-control`，不可写或不可信时 `DSH_REMOTE_DATA_DIR`（缺省为可执行目录）下的 `.runtime`，再退到当前用户私有的应用数据目录（Unix `<tmp>/dsh-remote-control-<euid>`，Windows `%LOCALAPPDATA%\dsh-remote-control`）），选定过程中先完成旧布局迁移；每一层都要先过目录信任判定（属于本用户、非符号链接、group/other 不可写），未通过则不写入也不导入，旧版共享临时目录不在候选内；配置路径由 `resolve_effective_config_path` 决定（可写且可信的 home 始终用 home 文件；只读 home 优先用可写目录已有配置，否则把有效 home 配置一次性 seed 过去）；只读与可写状态文件按设备 id 与更晚过期时间 `merge_states`。
- keep-awake：`POST /keep-awake` 或 `App::set_keep_awake` → `PowerManager::set_keep_awake_with`（持 `power.inner`）→ `config_api::persist_keep_awake`（持 `config_lock`）；只让 `keepAwake` 生效，若仍有其他待应用字段则保留旧 `activeRevision`；配置只读写不动时落 override 文件。
- 隧道：`main` 按配置创建并 `start()` 各 `TunnelManager`，`watch_parent` 兜底回收；生命周期与脚本参数见 [ARCHITECTURE.md](../docs/ARCHITECTURE.md)。
- 字段、默认值、状态文件与接口清单不在本页复制：见 [CONFIG.md](../docs/CONFIG.md)。

## 测试分布

- 内嵌单测：`auth.rs`、`config.rs`、`pages.rs`、`power.rs`、`request.rs` 文件内 `#[cfg(test)] mod tests`。
- 子模块单测：`config_store/tests.rs`、`config_api/tests.rs`。
- 无单测：`proxy.rs`、`state.rs`、`tunnel.rs`、`main.rs`，由 Node 套件用真实内核或 mock 覆盖：
  - [rust-core.smoke.test.mjs](../test/rust-core.smoke.test.mjs)：真实内核的配对/ticket/HTTP/SSE/WS 代理、admin、公共入口拒绝访问码、只读 home 状态回退、隧道监督器生命周期。
  - [wrapper.smoke.test.mjs](../test/wrapper.smoke.test.mjs)：wrapper spawn 内核、宿主路由与 QR、dispose 关闭手机监听、keep-awake 往返。
  - [config-api.test.mjs](../test/config-api.test.mjs)：默认 mock 内核；设置 `DSH_RC_REAL_CORE` 后追加真实内核的配置 API 与失败重启回滚用例。
  - [wrapper.compat.test.mjs](../test/wrapper.compat.test.mjs)：DSH 各版本 ticket 路径兼容。
- 运行命令：`npm run test:rust`（Rust 单测）与 `npm test`（Node 套件）；逐文件覆盖、环境变量与跳过条件见 [test/README.md](../test/README.md)，构建与工具链见 [scripts/README.md](../scripts/README.md)。

## 改动影响路由

| 改什么 | 同步文档 | 必跑测试 | 产物/其他 |
|---|---|---|---|
| [config.rs](src/config.rs) / [config_store.rs](src/config_store.rs) / [config_api.rs](src/config_api.rs) | [CONFIG.md](../docs/CONFIG.md)、[ARCHITECTURE.md](../docs/ARCHITECTURE.md) | `npm run test:rust`、`npm test`（至少 config-api、panel-config） | 重建并提交两个预编译内核 |
| [auth.rs](src/auth.rs) / [pages.rs](src/pages.rs) / [proxy.rs](src/proxy.rs) / [request.rs](src/request.rs) | [ARCHITECTURE.md](../docs/ARCHITECTURE.md)；路由或状态字段变化时含 [CONFIG.md](../docs/CONFIG.md) | 对应 Rust 模块测试、rust-core.smoke、wrapper.smoke、wrapper.compat | 重建并提交两个内核 |
| [state.rs](src/state.rs) | [CONFIG.md](../docs/CONFIG.md)、[ARCHITECTURE.md](../docs/ARCHITECTURE.md)；地址发现变化时含 [docs/01-lan-wifi.md](../docs/01-lan-wifi.md)、[docs/02-tailscale-funnel.md](../docs/02-tailscale-funnel.md) | rust-core.smoke、wrapper.smoke | 重建并提交两个内核 |
| [power.rs](src/power.rs) | [CONFIG.md](../docs/CONFIG.md)、[ARCHITECTURE.md](../docs/ARCHITECTURE.md) | Rust power 测试、config-api.test.mjs、wrapper.smoke | 重建并提交两个内核 |
| [tunnel.rs](src/tunnel.rs) | [examples/README.md](../examples/README.md)、[docs/03-vps-ssh-nginx.md](../docs/03-vps-ssh-nginx.md)、[docs/04-cloudflare-tunnel.md](../docs/04-cloudflare-tunnel.md)、[CONFIG.md](../docs/CONFIG.md) | rust-core.smoke | 重建并提交两个内核 |
| [main.rs](src/main.rs)（模块列表、启动流程、ready JSON） | [ARCHITECTURE.md](../docs/ARCHITECTURE.md)；接口或状态文件变化时含 [CONFIG.md](../docs/CONFIG.md) | `npm run test:rust`、`npm test`、实际启动一次内核核对 stdout 单行 ready JSON | 重建并提交两个内核；模块顺序规则见 [AGENTS.md](AGENTS.md) |
| 新增/移动模块或测试子模块 | 本页索引与路由、[AGENTS.md](AGENTS.md)（规则变化时） | `npm run test:rust`；涉及二进制结构时实际启动内核 | 重建并提交两个内核 |
| 文档本身 | 改标题或路径后跑 `node scripts/check-doc-links.mjs` | 链接校验 | 不改代码、不重建 |

## 已知注意点

- `is_public_request`：loopback 对端且带 `x-forwarded-for` 或 `cf-connecting-ip` 即视为公共入口；非 loopback 对端的转发头被忽略；直连按 `Host` 与已配置公开入口匹配（忽略端口）。改公共入口判定前同步测试与 [ARCHITECTURE.md](../docs/ARCHITECTURE.md)。
- 上游与 ticket 回调只校验 `http` scheme：`parse_upstream` 接受任意主机名，不强制 loopback；`fetch_ticket_blocking` 同样只校验 scheme。本机约束靠配置与 `DSH_REMOTE_TICKET_URL` 注入，收紧校验前同步 [ARCHITECTURE.md](../docs/ARCHITECTURE.md) 与测试。
- 别名迁移：`hkTunnelScript` / `hkTunnelPwsh` 永久可读；任一写回都把别名折叠为 `tunnelScript` / `tunnelPwsh`，扁平文档被包成 `{version, updatedAt, config}`；`POST /config/apply` 仅在可写、确有语义差异待应用（`pendingFields` 非空且所需确认齐全）且无需补生成访问码时经 `canonicalize_for_apply` 把扁平/别名/BOM 旧文档迁成规范嵌套文档并保留备份；`pendingFields` 为空时先返回 `changed:false`，`in-sync` 的 apply 是 no-op 不迁移，只读 home 不迁移。
- 启动期只允许三种写：首次创建文件、可写时为空的已启用访问码生成 6 位数字、可写时采纳 keep-awake override；端口回退绝不回写 `config.port`，只体现在运行时与 ready JSON，并在 `/status` 暴露 `requestedPort`/`effectivePort`/`portFallback`（`portFallback` 仅在 `requestedPort != 0` 且实际端口不同时为 true）；读取失败（非文件不存在）按无效文档进入安全模式。
- 安全模式的原样参考副本：`save_corrupt_copy` 把损坏原文原样另存，不参与启动、不再被内核改写，也不是带文件只读位的“只读副本”（Unix 写入权限为 0600）；配置目录与可写目录都不可写时不生成；副本路径只写 stderr 日志，`/status` 与 ConfigView 不返回路径（启动 warnings 只可能带 `corrupt-copy-saved` 标记）。
- 测试位置：`config_store` 的测试曾夹在 `config_store.rs` 生产函数之间，现已移到 [src/config_store/tests.rs](src/config_store/tests.rs)；`config_api` 同结构。新增测试放对应子模块或文件底部，不再插入生产代码之间。
- `proxy.rs` 的 PDF canvas 预算改写只命中 `documentpreview/client.pdf.js` 且保留原阈值作 fallback；未命中的响应原样返回，不报错。
