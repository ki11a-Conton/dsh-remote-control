# Node 宿主与浏览器端 — 模块手册

本页是根级入口文件、`lib/` 与 `locale/` 的模块手册。
内容范围：文件职责、关键导出、依赖关系、改动影响与必测项。
设计决策与不变量见 [ARCHITECTURE.md](ARCHITECTURE.md)；字段、默认值与完整路由契约见 [CONFIG.md](CONFIG.md)。
维护规则与文档地图见 [../AGENTS.md](../AGENTS.md)；测试约束见 [../test/README.md](../test/README.md)。

## 1. 文件索引

| 文件 | 职责 | 关键导出 / 入口 | 依赖方与备注 |
|---|---|---|---|
| [relay.js](../relay.js) | DSH Cordis 宿主插件，桥接 DSH 与 Rust 内核 | `name`、`inject`、`VERSION`、`apply`、`default` | 导入 `lib/pages.js`、`lib/dirs.js`；由 DSH 直接加载 |
| [lib/pages.js](../lib/pages.js) | 仅本机管理页 HTML | `adminPageHtml` | 生产仅被 `relay.js` 的 `/admin` 使用；测试直接 import（`wrapper.smoke`） |
| [lib/dirs.js](../lib/dirs.js) | 宿主目录枚举，供远程目录选择器 | `MAX_ENTRIES`、`DirError`、`resolveTarget`、`ancestryCrumbs`、`listDirectories` | 生产仅被 `relay.js` 的 `/__remote_ui__/dirs` 使用；测试直接 import（`dirs.test`） |
| [client.js](../client.js) | 浏览器端单文件模块：兼容层、管理面板、远程目录选择器 | `__ModuleLoader__.load` 注册 `dsh-remote-control` | 由 DSH 客户端模块管线直接下发，无构建步骤 |
| [locale/en.json](../locale/en.json) · [locale/zh.json](../locale/zh.json) | 插件市场元数据 | `meta.title`、`meta.description` | 不是界面词典；界面词典在 `client.js` 的 `DICT` |
| [cordis.patch.yml](../cordis.patch.yml) | bundle patch，插入宿主半边 | `insert` 项 `id` / `name` 均为 `dsh-remote-control` | 客户端半边由 `package.json` 的 `dsh.client` 声明 |
| [package.json](../package.json) | 包清单、导出、bundle 与脚本入口 | `exports`、`files`、`dsh.bundle`、`dsh.client`、`scripts` | 见 §3；发布清单含 `lib/pages.js` 与 `lib/dirs.js` |

### relay.js

- 导出：`name = 'remote-control'`、`inject = ['webServer']`、`VERSION`、`apply(ctx, rawConfig)`、`default { name, inject, apply }`。
- 职责一：票据提供者。
  - 在回环随机端口启动 `/ticket`，凭 `x-dsh-core-secret` 返回带 token 的 DSH 入口 URL。
  - 兼容两条 DSH 版本路径：`connection.authenticatedUrl(origin)` 与 `webserver/entry-url` 事件。
- 职责二：本机路由。
  - 通过 `webServer.register` 注册路由，并在 dispose 时统一注销。
- 职责三：核心子进程控制器。
  - 按 `DSH_REMOTE_CORE` → `bin/` → `core/target` 查找内核；`.js` 测试替身用当前 Node 启动。
  - 串行生命周期队列、generation 守卫、ready 行读取 `adminPort`、15s 启动超时。
  - 注入 `DSH_HOME`、`DSH_REMOTE_UPSTREAM`、ticket/secret、`DSH_REMOTE_PARENT_PID`、`DSH_REMOTE_DATA_DIR`。
- 职责四：配置 API controller 与回滚。
  - 写锁串行化写操作；转发前比对磁盘 `baseRevision` 与 SHA-256 修订。
  - Node 不解析配置 JSON，只缓存核验过的 opaque bytes 作为回滚目标。
  - 重启失败时保存 rejected 副本、校验缓存修订、原子恢复旧字节并重启；恢复路径见 [ARCHITECTURE.md](ARCHITECTURE.md)。
- 另有：`/doctor` 诊断探测、`/status` 附加 QR SVG、`dispose` 退出清理。

#### 路由分组

`NS = /__remote_control__`；`REMOTE_UI_NS = /__remote_ui__`。

| 分组 | 路由与方法 | `auth` 声明 | 守卫与行为 |
|---|---|---|---|
| 公开只读 | `NS/status`、`NS/admin`、`NS/doctor`（GET/HEAD） | `anonymous` | 其它方法 405；`status` 返回内核状态并附加二维码，`admin` 返回本机管理页，`doctor` 返回语言中立的诊断项 |
| CSRF 头 POST | `NS/refresh`、`NS/revoke`、`NS/device-panel`、`NS/keep-awake`（POST） | `anonymous` | 必须 POST 且带 `x-dsh-remote-control: 1`，否则 405 / 403；写操作经写锁串行化 |
| 配置 | `NS/config`（GET + POST）、`NS/config/apply`（POST）、`NS/access-code`（POST） | `required` | 处理函数重复校验 CSRF 头、回环对端、Host、Origin / Sec-Fetch-Site；写请求还需 `application/json` |
| 远程目录 | `REMOTE_UI_NS/dirs`（POST） | `anonymous` | 在 NS 之外；供已配对远程设备的目录选择器调用；静态头不是鉴权，远程身份由 Rust 内核代理层校验 |

- 只有 `/config` 同时支持 GET 与 POST；`/config/apply` 与 `/access-code` 只接受 POST。
- 配置路由只注册在 `NS` 下；远程监听器只对 `panelAccess` 为真的设备的固定白名单放行它们，其余子路径返回 404。完整请求头、请求体与错误码契约见 [CONFIG.md](CONFIG.md)。
- `/__remote_ui__/dirs` 放在 NS 外，是因为内核在自身监听器上拥有 `/__remote_control__/*`，只对配对页、`/pair`、`/whoami` 与面板白名单让路，其余子路径返回 404。

### lib/pages.js

- 只导出 `adminPageHtml()`：仅本机可访问的电脑管理页，内联 CSS / JS，纯中文文案，无外部资源。
- 页面脚本内联在 `<head>`、位于 `#root` 之前；通过异步 `fetch` 回调在 `#root` 解析完成后渲染。
- 页面每 5s 读取 `/status`：成功 5000ms 后再次轮询，失败 10000ms 后重试。
- 页面用 `x-dsh-remote-control: 1` 头 POST `/refresh` 与 `/revoke`。
- CSP 与 `X-Frame-Options: DENY` 由 `relay.js` 的 `/admin` 响应头设置，不在本文件内。
- 配对页与错误提示页不在此文件，由 Rust 内核 `core/src/pages.rs` 渲染；见 [../core/README.md](../core/README.md)。

### lib/dirs.js

- 导出 `MAX_ENTRIES = 1000`、`DirError`、`resolveTarget`、`ancestryCrumbs`、`listDirectories`。
- 路径解析：空输入为主机 home，`~` 展开为 home，其余按宿主 cwd 解析为绝对路径；客户端只传绝对路径。
- 只列目录，不读文件内容；指向目录的符号链接会被跟随；以 `.` 开头的隐藏项只标记 `hidden: true`，不过滤。
- 排序用 `localeCompare`；超过 1000 条截断并置 `truncated: true`；Windows 额外返回存在的盘符 `roots`。
- 错误码：`not-found`、`not-directory`、`denied`，由 `/__remote_ui__/dirs` 分别映射为 404、400、403，错误响应体为 `{error, message}`。
- 没有白名单：这是宿主操作者自己的机器，已配对远程设备可枚举宿主目录。

### client.js

- 浏览器端单文件模块，逻辑分区见 §2。
- 不通过打包器生成；顶层先执行兼容 IIFE，再向 `window.__ModuleLoader__.load` 注册工厂。
- 远程移动端仅对可编辑的 `[data-composer-input]` 消息输入区处理普通 Enter 与 `beforeinput.insertParagraph`，转发标准 `beforeinput.insertLineBreak`，由宿主 Lexical 插入换行节点。
- 本地页面、远程电脑、修饰键发送快捷键、其它输入框与输入法候选确认不接管；发送按钮沿用宿主行为。
- 适配不读取私有编辑器属性，不直接修改 DOM 内容；输入法组合及结束短窗口不接管，监听经 `ctx.effect` 清理且重复安装幂等。
- 浏览器需支持带 `getTargetRanges` 的 `InputEvent`；能力缺失时保留原始输入，不吞键；该兼容层依赖宿主消息输入标记和标准换行事件处理，新宿主版本与真实手机输入法仍需验收。

## 2. client.js 逻辑分区

| 区块 | 职责与关键约束 |
|---|---|
| 浏览器兼容 IIFE | 位于文件最顶层、在 `__ModuleLoader__.load` 之前执行；特性探测确认缺失才安装，不覆盖原生实现 |
| URL 修复 | 修正 `dsh-resource://` 地址的 `URL.hostname` 解析缺失，仅影响该协议 |
| Worker 兼容 | 只在检测到缺失 API 时包装 `blob:` module Worker；`installDshLegacyApis` 必须源码自包含，以便 `.toString()` 注入 Worker |
| PDF 画布预算 | 写入全局 `__DSH_PDF_MAX_AREA__` 与 `__DSH_PDF_MAX_DIM__`（单边 8192）：iOS 18 以下旧上限 16,777,216，其余 67,108,864；已存在则不覆盖 |
| 模块注册 | `__ModuleLoader__.load({ id: 'dsh-remote-control', factory(require) })`，工厂返回 `{ inject: ['slots'], apply(ctx) }` |
| 宿主原语与回退 | `require('react')` 与 `@deepseek-ai/dsh-client-ui-primitives`；Button、Modal、Tag、StateDot、Switch、SegmentedControl、Input、Toast 各有本地回退组件 |
| i18n | `DICT` 含 zh/en 两表；`translate` 缺失键回退英文再到 key；语言由 `<html lang>` 判断（`/^zh/i`），`MutationObserver` 监听切换并通过 `useLang` 订阅 |
| 纯配置模型 | `normalizeConfigView`、draft 与校验函数、`buildConfirmPlan`、`derivePanelModel` 等均为 data-in / data-out，不读写组件状态 |
| API client | `apiRequest` 统一加 NS 前缀、`x-dsh-remote-control: 1`、`credentials: same-origin`；`normalizeApiError` 归一错误码、details、fields、view |
| 样式注入 | `PANEL_CSS` 注入 `<style id="dsh-remote-control-panel-css">`；只做布局，颜色优先走宿主 `--dsw-*` token 与 `var()` 回退；少数回退或底板位置保留裸固定值（如二维码白底、`.rc-qr-fallback` 的 `#555`） |
| Panel 组件 | 多组状态与引用（`useState` / `useRef`）；渲染由 `derivePanelModel` 等纯模型驱动，见下方状态机要点 |
| 目录选择器 | 独立子系统，见下方要点；样式与面板分离，使用 `PICKER_CSS` |
| apply 注册 | 按 `isLocalPage()` 分流，见下方要点 |

### Panel 状态机要点

- 轮询：每 5s 拉取 `/status`；`focus` 与 `visibilitychange` 唤醒；`busy` 期间跳过轮询。
- 单飞：写操作通过 `busyRef` 串行，同一时刻只有一个写请求；超过 5s 标记 `slowBusy`。
- 修订：`baseRevision` 依次取 `status.configState.revision`、配置 `revision`、`activeRevision`，缺省为 `missing`。
- 确认：首次写入被内核要求确认（400 `confirmation-required`）后，由 `buildConfirmPlan` / `requiredConfirmFields` 生成确认项；确认期间收到 409 会刷新并在原对话框重算确认计划。
- 409：刷新配置；高级编辑保留本地草稿并移除保存 / 应用入口，由用户放弃或重新核对。
- 422 / 回滚 / 恢复：`config-invalid` 时强制刷新；`rolledBack: true` 显示已回滚提示，`rolledBack: false` 进入恢复态并以 `POST /config/apply` 作为唯一重试入口。
- 旧内核降级：缺少 `configState` 或配置接口返回 404 / 405 / 501 时标记不支持，保留只读状态展示并隐藏编辑控件。
- 解析错误防抖：同一解析错误第二次轮询命中或持续 1.5s 才展示，避免外部编辑器半写文件闪烁。
- 安全渲染：不可信值只走 React 文本节点；唯一的 `dangerouslySetInnerHTML` 是宿主生成的 `qrSvg`。
- 缺失配置：`state === 'missing'` 时「重建」发 `POST /config`（`baseRevision: 'missing'`），不调用 `/config/apply`。

### 目录选择器子系统

- `PICKER_ZH` 与 `PICKER_TEXT` 在模块加载时求值并冻结：先看 `<html lang>`，再回退 `navigator.languages` / `navigator.language`。
- 该语言选择不随运行中 `<html lang>` 切换而变化；当前记为已知行为 / 潜在改进点。
- 只在远程页安装；通过 `ctx.inject(['remote', 'remote.directoryPicker'], ...)` 替换 `remote.directoryPicker.pick()`，并以 `__dshRemotePickerInstalled` 防重复补丁。
- 后端只调 `POST /__remote_ui__/dirs`；选中绝对路径后交回 DSH 原有的添加工作区流程。
- 单实例：`activePicker` 存在时复用当前会话与 Promise；关闭后再次打开为新会话。
- 主按钮：初始文案「选择文件夹」（英文 `Choose folder`）；渲染后点名当前文件夹「选择「{name}」」（英文 `Use “{name}”`），可见文本位于内层 `.rcp-btn-label`（单行 `text-overflow: ellipsis`），中文超过 8 字符、英文超过 16 字符时先截为 7 / 15 字符加 `…`，窄屏再由 CSS 省略号收口；`aria-label` 与 `title` 保留完整名称，目录名中的 `$` 序列按字面保留，不被模板替换改写。
- 草稿拦截：`input` / `change` 后输入值不等于当前已渲染目录即视为 dirty，显示「路径已修改，按「前往」打开后再选择。」并禁用主按钮；点击处理器同样拒绝与当前目录不一致的草稿，导航开始时清空 dirty 状态与提示。
- 加载态：首次加载在列表区显示居中 loading block（`.rcp-loading`、`aria-hidden` 的 spinner 与「正在读取…」）；已有列表时导航保留旧行并加 `.is-stale`（半透明、不可点击、逐行 disabled），不显示 loading block。
- 提交守卫：导航进行中、失败后或草稿被修改时主按钮保持禁用，只提交与输入框一致的当前已渲染目录。
- 错误态：`status` 以 `role="alert"` 显示「读取失败：」加本地化原因；后端 `not-found` / `not-directory` / `denied` 分别映射「文件夹不存在」「这不是文件夹」「没有权限访问」，其余错误（HTTP、非 JSON、网络失败）统一为「请检查网络连接后重试」；不直接显示后端 `message`。
- 重试：错误态提供「重试」按钮，重新请求上次失败的目标路径；成功后清除 `is-error`、恢复 `role="status"` 并按新目录渲染。
- 面包屑：当前项 `.rcp-crumb.is-current` 使用主文本色、`aria-current="location"` 且无下划线，不绑定点击并设 `tabindex="-1"`（避免 dirty 草稿被误丢）；祖先项用次文本色无下划线；相邻项之间是 `aria-hidden` 的空文本 `.rcp-crumb-sep`，由 CSS `::before` 绘制 chevron；渲染后滚动到最右显示当前项。
- 滚动与焦点：新目录渲染后列表 `scrollTop` 归零；仅当焦点丢失（无焦点、在 `body`、已脱离文档或 disabled）时，成功渲染聚焦首行、空目录聚焦面板，失败聚焦重试按钮（重复失败聚焦新重试按钮），重试成功回到首行；Tab 陷阱在焦点移动时调用 `scrollIntoView({ block: 'nearest', inline: 'nearest' })`。
- 可访问性：焦点进入面板、背景 `inert`、拦截 Escape 与全部 Tab、关闭时恢复原焦点；`prefers-reduced-motion: reduce` 下停用 spinner 动画与 stale 过渡。
- 视口：通过 `visualViewport` 的 `resize` / `scroll` 同步遮罩高度与 `top`（整数像素），关闭时移除监听；无 `visualViewport` 时安全跳过。
- 决策依据见[目录选择器最小 UX 修复决策](../.agents/notes/2026-12-30-directory-picker-minimal-ux.md)。

### apply 注册分流

- `isLocalPage()`：协议为 `dsh-app:`，或 hostname 为 `127.0.0.1`、`localhost`、`::1`、`[::1]` 时为真。
- 本机页：注入面板 CSS，注册 `settings.section`（`id: 'remote-control'`，`order: 110`）与 `plugins.bundle.config`（`key: 'dsh-remote-control'`），两处渲染同一 `Panel`。
- 远程页：先清理旧的 `dsh-rc-layout` 本地存储并安装目录选择器，再静默请求 `NS/whoami`（有 `AbortController` 时 3 秒超时；`fetch` 不存在或请求失败即放弃）；只有 `panelAccess === true` 才注册同一面板，其余保持原样 DSH 页面，不出现空设置项。

## 3. 对外契约与依赖

- `package.json` 导出：`.` → `./relay.js`、`./client` → `./client.js`、`./locale/*.json`、`./package.json`。
- `package.json` 的 `dsh.bundle.patch` 指向 `./cordis.patch.yml`；`dsh.client` 声明 `platform: web`、`immediately: true`、注入 `@deepseek-ai/dsh-client-ui-plugin-manager`、外部依赖 `react` 与 `@deepseek-ai/dsh-client-ui-primitives`。
- 运行时依赖只有 `qrcode`；`ws` 仅在 devDependencies 供测试使用。
- 兼容不变量：不声明 `engines.dsh`，不声明 `@deepseek-ai/dsh*` peer 依赖；除 `webServer` 外所有 DSH 服务均惰性解析。
- `cordis.patch.yml` 的 `name` 必须是裸包名 `dsh-remote-control`，与 `client.js` 注册 id 对应；`id` 同值。
- `locale/*.json` 仅是插件市场元数据 `meta.title` / `meta.description`，需与 `DICT.zh/en` 的 `title` / `subtitle` 镜像；测试会校验镜像关系。
- 所有管理类 POST 路由与配置 `GET /config` 要求请求头 `x-dsh-remote-control: 1`；公开只读 GET 不要求。
- 配置写路由要求 `content-type: application/json`，请求体上限 32 KiB（`CONFIG_MAX_BODY_BYTES`）。
- 其余会读取请求体的管理 POST（`/revoke`、`/device-panel`、`/keep-awake`、`/__remote_ui__/dirs`）上限 16 KiB；`/refresh` 不读请求体。
- `baseRevision` 取值为 `sha256:<64 位十六进制>` 或 `missing`；写路由请求体键受白名单校验：`/config` 为 `baseRevision`、`changes`、`confirm`，`/config/apply` 为 `baseRevision`、`confirm`，`/access-code` 为 `baseRevision`、`action`、`value`、`confirm`。
- 配置视图、状态字段、请求体上限与回滚语义的权威定义见 [CONFIG.md](CONFIG.md)；`baseRevision` 取值格式、写路由请求体键白名单与 relay 错误码以 `relay.js` 的 `validateConfigPayload` 与错误映射实现为准，本页仅摘要。
- 新增 `lib/` 模块必须同步 `package.json` 的 `files`；`lib/pages.js` 与 `lib/dirs.js` 由 `wrapper.compat.test.mjs` 的发布清单用例守着。

## 4. 改动影响路由与必测测试矩阵

`npm test` 是总入口，运行 `package.json` 中列出的 9 个 Node 测试文件；测试编写约束见 [../test/README.md](../test/README.md)。

| 改动区域 | 主要测试文件 | 覆盖重点 |
|---|---|---|
| client.js 兼容 IIFE、polyfill、URL、Worker | `test/browser-compat.test.mjs` | 缺失 API 补齐、原生不被覆盖、幂等、Worker prelude 自包含、`dsh-resource` hostname |
| client.js PDF 画布预算（`__DSH_PDF_MAX_AREA__` / `__DSH_PDF_MAX_DIM__`） | 无自动化覆盖 | 当前测试零断言；靠真机验收或补 VM 用例 |
| client.js 配置模型、i18n、面板 CSS、Panel 状态机、API 归一 | `test/panel-config.test.mjs` | 卡片与文案、待应用 / 确认 / 409 / 422 / 回滚 / 恢复、旧内核降级、诊断、注入安全、DICT 与 locale 镜像 |
| client.js 目录选择器与主题 | `test/picker-theme.test.mjs` | token 与深色回退、当前项高亮/不可点、chevron 分隔符、初始 loading block、主按钮点名当前目录与 CSS 省略号、`$` 序列名称、脏草稿拦截与提示、导航 stale 禁用与滚动/焦点恢复、空目录/失败/重试焦点回退、visualViewport 同步与清理、POSIX 根/深面包屑、本地化错误与重试、单实例、提交守卫、关闭路径、焦点陷阱、仅远程页安装、英文回退 |
| relay.js 路由、QR、管理页、核心生命周期、dispose | `test/wrapper.smoke.test.mjs` | 拉起内核、`/status` + QR、`/admin`、`/refresh` 守卫、退出关闭监听 |
| relay.js 票据提供者、DSH 版本兼容、manifest 不变量 | `test/wrapper.compat.test.mjs` | `connection.authenticatedUrl` 与 `webserver/entry-url` 两条路径、无 `engines.dsh` / peer 不变量、发布清单含 `lib/pages.js` 与 `lib/dirs.js` |
| relay.js 配置路由门禁、写锁、修订比对、回滚、恢复、缓存 | `test/config-api.test.mjs` | 路由声明、透传、409、重启回滚、无缓存不假回滚、M2 / M5 缓存校验、apply 恢复、旧内核 501 |
| lib/dirs.js | `test/dirs.test.mjs` | 仅目录、排序、隐藏标记、符号链接、错误码、路径解析、面包屑、1000 截断、盘符 |
| 内核与宿主联动、管理 / 配置接口端到端 | `test/rust-core.smoke.test.mjs`；`config-api` 中可选真内核用例 | 内核 HTTP / WS 冒烟；设 `DSH_RC_REAL_CORE` 后启用真实内核回滚与恢复用例 |
| `package.json` 兼容、依赖与发布清单不变量 | `test/wrapper.compat.test.mjs` | 无 `engines.dsh`、无 `@deepseek-ai/dsh*` peer、运行时依赖只有 `qrcode`；发布清单含 `lib/pages.js` 与 `lib/dirs.js` |
| `locale/*.json` 元数据镜像 | `test/panel-config.test.mjs` | `meta.title` / `meta.description` 与 `DICT` 的 `title` / `subtitle` 镜像 |
| `cordis.patch.yml`、`package.json` 的 `exports` / `dsh.bundle` / `dsh.client` | 无自动化覆盖 | 需人工核对或补测试；`files` 的宿主运行时模块已由 `wrapper.compat.test.mjs` 覆盖 |

- 改 `lib/pages.js` 后必跑 `wrapper.smoke`；`/admin` 的 CSP 与 `X-Frame-Options` 目前无断言，改动时人工核对或补断言。
- 改客户端文案、`DICT` 或 `locale/` 后必跑 `panel-config`（i18n 用例）。
- 改 `client.js` 兼容层或注册顺序后必跑 `browser-compat`、`picker-theme`、`panel-config`。
- 改 `relay.js` 任何路由或配置事务后必跑 `wrapper.smoke`、`wrapper.compat`、`config-api`。
- Rust 内核相关改动另跑 `npm run test:rust` 并见 [../core/README.md](../core/README.md)。

## 5. 已知约束与易踩坑

- `client.js` 是无构建单文件浏览器模块，整份作为 top-level 代码下发；不能随意添加 ESM `import`，兼容 IIFE 必须保持在 `__ModuleLoader__.load` 之前。
- `browser-compat` 与 `picker-theme` 把整份 `client.js` 放进 VM 执行；`panel-config` 另外按源码字符串切片 / `includes` 断言（如 `const DICT = {` 标记、CSS 原文）。
- 改源码标记字符串、CSS 原文/类名或注册结构会直接破坏上述源码断言测试，改后跑对应测试文件。
- `installDshLegacyApis` 依赖 `.toString()` 注入 Worker，必须保持源码自包含，不能引用外部闭包变量。
- `PICKER_TEXT` 语言在模块加载时冻结，不随页面语言切换；这是已知行为与潜在改进点。
- `locale/*.json` 不是界面词典，改界面文案只改 `client.js` 的 `DICT`，并同步元数据镜像。
- `configApi.request` 与 `configApi.regenerateCode` 是未使用的定义，列为技术债；清理时同步测试与调用点。
- `/status` 在内核不可达或重启中返回 503（`rust-core-unavailable` / `core-restarting`），不是 `running: false`；`running: false` 只来自内核自身状态。
- Node 不解析配置 JSON，只按字节缓存与回滚；任何字段级逻辑都在 Rust 内核与 `client.js` 纯模型里。
- 核心异常退出不会自动重启；`POST /config/apply` 是唯一恢复入口，其它路由保持 503。
- Unix 下 `dispose` 只向进程组与进程发送 SIGTERM，不等待、不升级 SIGKILL；核心通过 `DSH_REMOTE_PARENT_PID` 看护父进程，父进程消失时自行关闭隧道。
- Windows 下退出清理使用 `taskkill /T /F`；内核运行时会锁住 `bin/` 文件，重建前先停核心（见 [../AGENTS.md](../AGENTS.md)）。
- 管理页脚本在 `<head>` 内联、先于 `#root` 解析；DOM 访问必须留在异步回调内，`wrapper.smoke` 钉住该顺序；CSP 为 `default-src 'self'` 加内联 style/script，允许 `data:` 图片。
- 函数预算：新增或修改函数保持 ≤50 行；既有超限函数不得继续增长，触及时原位提取子函数并补测试。
- 例外：`DICT` / CSS / HTML 模板数据、必须源码自包含的 `installDshLegacyApis`；完整决策见 [超大文件拆分决策](../.agents/notes/2026-12-30-large-files-modularity.md)。
