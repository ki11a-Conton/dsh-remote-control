# test/ — 覆盖与运行手册

- 职责：用 Node 测试覆盖 relay 包装器、浏览器端配置面板与目录选择器、兼容层、目录浏览与 Rust 内核冒烟路径。
- 编写约束见 [AGENTS.md](AGENTS.md)；根规则见 [../AGENTS.md](../AGENTS.md)。
- 相关手册：[Node 宿主说明](../docs/NODE-HOST.md)、[Rust 内核手册](../core/README.md)、[脚本手册](../scripts/README.md)。

## 运行方式

```powershell
npm install
npm test
npm run test:rust
```

- Node.js ≥ 22；`qrcode` 是运行时依赖，`ws` 是仅测试使用的 devDependency。
- `npm test` 在 `package.json` 中直接调用 `node --test` 并显式列出 9 个测试文件，不依赖通配符。
- Node 测试运行器按文件隔离进程；每个文件内部再由各自的 harness 隔离临时目录、环境变量、端口与子进程。
- `npm run test:rust` 不是 Node 测试：它运行 `core/` 内嵌的 Rust 单元测试，经 [../scripts/README.md](../scripts/README.md) 的跨平台入口执行 `cargo test --release`。
- 未设置 `DSH_RC_REAL_CORE` 时，可选真实内核配置 API 用例显示 skip；其余 Node 用例照常运行。
- 各文件覆盖主题见下表；总通过数与验证快照只放在根 [AGENTS.md](../AGENTS.md)。

### 测试环境变量

| 变量 | 作用 | 默认与注意 |
|---|---|---|
| `DSH_RC_REAL_CORE` | 启用 `config-api.test.mjs` 的可选真实内核用例 | 指向已重建的本平台内核（建议绝对路径）；未设置或路径不存在时这些用例 skip，测试不会自动构建 |
| `DSH_REMOTE_CORE` | relay/内核选择覆盖，也是 mock 内核机制 | `config-api.test.mjs` 用它指向临时目录中的 mock `.mjs` 内核或真实内核；`rust-core.smoke.test.mjs` 也把它作为内核候选路径；由 harness 保存/恢复，不要长期导出 |
| `DSH_TEST_PWSH` | Windows 隧道用例指定 PowerShell 可执行文件 | 未设置时自动探测 `pwsh`；找不到时隧道用例 skip |
| `DSH_SMOKE_DEBUG` | 输出 smoke 用例捕获的内核 stderr 或 wrapper info 日志 | 默认关闭；只在排查失败时设置 |
| `DSH_HOME` | 测试隔离用 home | 由测试临时设到 `mkdtemp` 目录并在 `finally` 恢复；不要手动指向真实 `~/.dsh` 或 profile |
| `DSH_REMOTE_CORE_RESTART_ATTEMPTS` | relay 内核自动重建的尝试预算 | harness 按用例设置：`0` 关闭重建（既有「内核停住，只有 apply 能恢复」用例保持原语义），`5` 开启；生产默认 5 |
| `DSH_REMOTE_CORE_RESTART_BASE_MS` | 内核重建的基础退避毫秒数 | 仅在需要缩短退避的自愈用例里设置（如 `20`、`1500`）；生产默认 1000，下限 20 |
| `DSH_REMOTE_CORE_RESTART_STABLE_MS` | 内核重建的稳定窗口毫秒数（窗口到期即清零 `attempts` 与 `exhausted`） | 仅在需要验证归零的用例里设置（如 `300`）；生产默认 60000，下限 20 |

## 逐文件覆盖映射

| 文件 | 被测对象与机制 | 覆盖主题 | 跳过条件与备注 |
|---|---|---|---|
| `rust-core.smoke.test.mjs` | 真实预编译内核；loopback mock DSH upstream/ticket 回调；临时 `.test-tmp-*` home；`ws` 做 WebSocket 对端 | ① 配对页与公网守卫、访问码、Chromium/WebKit `Origin: null` 同源 POST、一次性配对 token、首次导航的票据交换与滑动续期、`whoami` 面板访问探测、面板白名单放行与管理接口改面板开关、路径反斜杠与点段拒绝 400、启动合并遗留回退状态与删除墓碑、跨 home 遗留过滤、HTTP API 代理的 Host/Origin 重写、跨站拒绝、WebSocket echo、refresh/revoke、端口回退不改写 `config.port`；② DSH home 不可写或不可用（含 `DSH_HOME` 指向普通文件）时状态目录回退到每用户私有目录，且落在不可信目录里的状态既不采用也不删除；③ 主/附加隧道监督器以 `-ParentPid` 启动、状态列出、随内核进程树退出；④ home 根里的旧布局安装（config/state/`.bak`）启动时移进 `remote-control/`：`/status` 的 `statePath` 指新位置、已配对设备与面板访问保留、旧文件清空、`backups/pre-layout-*` 存旧字节、旧 `.bak-<stamp>` 改名为 `backups/config-<stamp>.json`，重启不重复迁移 | 缺内核候选文件时 skip；隧道用例另需 Windows `pwsh`（可由 `DSH_TEST_PWSH` 指定）或 Unix `/bin/bash` |
| `wrapper.smoke.test.mjs` | 假 DSH 宿主 + `relay.js` `apply()` + 真实内核；管理页脚本用例用 VM 与最小 DOM | ① 内核启动、host 路由与 QR SVG、admin 页面、refresh CSRF 守卫、revoke 校验、device-panel 的 403/405/400/404 透传、目录浏览路由的 CSRF/错误码、keep-awake 切换（Windows 断言生效与落盘）、dispose 后关闭手机监听端口；② 管理页脚本在 body 与 `#root` 就绪后才渲染，而非 `<head>` 阶段 | 真实内核用例在找不到内核候选时 skip；管理页脚本用例纯 VM，始终运行 |
| `wrapper.compat.test.mjs` | 假 DSH 宿主（两种票据形态）+ `relay.js` `apply()` + 真实内核 + mock upstream；清单用例读取 `package.json` | ① DSH 0.2.x `connection.authenticatedUrl()` 与 0.3+/0.4+ `webserver/entry-url` 两条“配对→换票→进入应用”路径；② 11 条路由的 `auth` 声明（配置路由 `required`，其余 `anonymous`，含 `device-panel`）与诊断项语言中立；③ 清单无 `engines.dsh`、无 `@deepseek-ai/dsh*` peer 依赖、运行时依赖只有 `qrcode`；④ 发布 `files` 含 `lib/pages.js` 与 `lib/dirs.js` | 两条票据路径用例在缺内核候选时 skip；清单用例只读清单，始终运行 |
| `config-api.test.mjs` | 假 DSH 宿主 + `relay.js` `apply()`；默认在临时 `DSH_HOME` 写入内嵌 mock `.mjs` 内核并通过 `DSH_REMOTE_CORE` 指向它；真实用例改为指向 `DSH_RC_REAL_CORE`，重启失败用 fail-wrapper 注入 | 默认用例：路由声明/门禁/GET 透传/状态字段；save/apply/access-code 透传、409/422、live 写入与缓存；restart 回滚恢复 `lastAppliedBytes`、保留 `.rejected-<时间>.json` 并刷新缓存；无缓存时失败不假装回滚；缓存刷新失败阻止陈旧回滚；keep-awake 不缓存待应用外部编辑；内核停止后仅 `/config/apply` 可恢复、其余 503；无效磁盘的恢复失败与安全模式重启；legacy 内核 404/405 映射 501 `unsupported-config-api` 且旧路由仍可用；keep-awake 断言按平台分支（Windows 生效并落盘，其它平台 501 `keep-awake-unsupported` 且磁盘不变）；内核意外退出后的自动重建（默认关闭重建以保持既有语义，`recovery:true` 的用例覆盖自动重建、预算耗尽可见、重建窗口内请求等待、dispose 取消排期、手动 apply 只启一代内核，重启次数由 mock 内核写入 `mock-core-boots.log` 核对）；可选真实内核用例覆盖端到端、失败回滚、恢复与 keep-awake 边界 | 可选真实内核用例在未设置 `DSH_RC_REAL_CORE` 或路径不存在时 skip；默认 legacy 用例也走 mock，不读 shipped binary |
| `panel-config.test.mjs` | 从磁盘读取 `client.js` 注入 VM；自建 mini React、DOM 节点、事件/计时器与内存 mock server/fetch；无浏览器、无外网 | 五卡顺序与局域网/访问码父子关系、二维码/复制与中英标签；LAN 关闭空态、公开访问码例外、运行失败态；待应用 live/restart、确认字段与 `baseRevision`、共享提交、恢复失败/重试、缺失状态重建；访问码弹窗校验/409；设备行面板访问开关、远程页按面板访问注册分流与页脚文案；高级折叠、脏字段、校验、影响确认、冲突重载、只读与解析错误；诊断自动运行/关闭中断/重试/verdict 分组/i18n；旧内核只读降级；不可信文本不注入 HTML；DICT 中英对齐、日期/单复数、CSS 契约、焦点归还与陈旧计时器 | 全部默认运行；不加载真实浏览器，不进行像素布局或真实对比度检查 |
| `picker-theme.test.mjs` | 每个用例新建 VM 加载 `client.js`，配自建 FakeDOM、mock fetch 与 localStorage；按远端页面应用插件 | CSS 语义令牌/深浅回退/color-mix 回退/触控尺寸/紧凑布局、当前 crumb 高亮/不可点与 chevron 分隔符；打开、标题、根目录、隐藏项与逐级导航；初始 loading block、主按钮点名当前文件夹与内层 label 省略号、目录名 `$` 序列按字面保留、脏草稿提示并拦截提交、导航 stale 禁用旧行、列表与面包屑滚动重置、首行焦点恢复；Go/Enter（输入法组合 Enter 不拦截）与空目录/截断状态；空目录/失败/重试焦点回退（panel/retry/首行）；单实例、样式只注入一次、重开新状态；加载中/失败后/脏草稿禁止提交，失败保留旧列表并阻止提交；选择/取消/关闭/Escape/遮罩五条关闭路径只 resolve 一次；本地化错误（not-found/not-directory/denied/通用）与重试恢复；焦点进入/归还、背景 inert、Tab 陷阱；`visualViewport` 高度/offsetTop、resize/scroll 同步与关闭清理；POSIX 根与深面包屑；`pick` 只 patch 一次与 `installed` 标记；仅远端页面安装，本地保留 DSH 并挂面板；英文回退 | 全部默认运行；FakeDOM 选择器只支持有限语法，行为与真实浏览器布局/对比度仍需人工验收 |
| `browser-compat.test.mjs` | VM 新建旧 WebView 上下文，删除现代标准 API 并模拟 `dsh-resource:` 的 `URL.hostname` 为空，再加载 `client.js`；另建原生上下文对照 | 缺失 API 补齐与 `dsh-resource:` hostname 修复；原生实现不被替换、不包装 Worker；重复安装幂等与 Worker prelude 自包含；逐项标准语义：`Map`/`WeakMap.getOrInsert*`、`Math.sumPrecise`、`RegExp.escape`、`Promise.try`/`withResolvers`、`AbortSignal.any`/`Array.prototype.toReversed`、`Uint8Array` base64/hex 编解码 | 全部默认运行；原生保留用例在宿主 Node 尚不提供任何新 API 时提前返回，不标记 skip |
| `dirs.test.mjs` | 直接 import `../lib/dirs.js`；临时目录建在 `os.tmpdir()` | 子目录按 `localeCompare` 排序、隐藏项标记但保留、文件与更深层不列出、绝对路径与 home/crumb；大小写混合目录名在大小写敏感文件系统上同样成立；目录符号链接被跟随；缺失/非目录错误码；`resolveTarget` 的 `~`、空串与相对路径；`ancestryCrumbs` 从根到目标的绝对路径；`MAX_ENTRIES` 截断；win32 才提供盘符根 | 符号链接用例在文件系统不支持时 skip；盘符断言按 `process.platform` 分支；其余默认运行 |
| `mobile-newline.test.mjs` | 新 VM 加载 `client.js`，最小消息编辑器与 InputEvent 替身 | 远程移动端 Enter 转发一个标准换行事件、段落输入转换、原生换行放行、输入法保护、修饰键与只读/其它输入框隔离、幂等安装与清理、缺失浏览器能力时不丢弃原始输入 | 全部默认运行；真实 Lexical、光标与手机输入法需浏览器/设备验收 |

## 隔离与清理

- `rust-core.smoke`、`wrapper.smoke`、`wrapper.compat` 的真内核用例把 DSH home 建在插件的 `.test-tmp-*`，由子进程环境传入；`dirs` 与 `config-api` 把临时目录建在 `os.tmpdir()`。
- `config-api` 的 harness 保存并恢复 `DSH_HOME` 与 `DSH_REMOTE_CORE`，结束时先 `dispose`/lifecycle，再关 host server，最后删临时目录。
- `wrapper.smoke` 与 `wrapper.compat` 同样保存/恢复 `DSH_HOME`，在 `finally` 中关闭生命周期、host server、mock upstream 并删除 `.test-tmp-*`。
- `rust-core.smoke` 通过 `taskkill /T /F`（Windows）或 Unix `SIGTERM`/`SIGKILL` 清理内核及其隧道子进程，并关闭 mock HTTP/WS 服务、删除临时目录。
- `rust-core.smoke` 的布局迁移用例把 `DSH_HOME`、`DSH_REMOTE_DATA_DIR`、`TEMP`/`TMP`/`TMPDIR` 与 `LOCALAPPDATA` 全部指向临时树，三层 base 都落在隔离目录内，不触碰真实 home、共享临时目录或每用户回退目录。
- 所有真实 socket 只绑定 `127.0.0.1` 的临时端口；VM 用例不发真实请求，mock server 只在内存中响应。
- `dirs` 的临时树在 `finally` 删除；`panel-config`、`picker-theme`、`browser-compat` 不落盘业务数据。

## 跳过条件

- 缺少内核候选文件：`rust-core.smoke`、`wrapper.smoke`、`wrapper.compat` 的真内核用例调用 `t.skip`，并提示先运行构建脚本；测试不会自行构建。
- Windows 隧道用例需要 PowerShell 7；可用 `DSH_TEST_PWSH` 指定，探测不到则 skip。
- Unix 隧道用例需要 `/bin/bash`；不存在则 skip。
- 符号链接不可用时 `dirs` 的符号链接用例 skip。
- 可选真实内核配置 API 用例在未设置或找不到 `DSH_RC_REAL_CORE` 时 skip。
- `browser-compat` 的原生保留用例在宿主 Node 太旧、没有任何新 API 可对照时提前返回。

## 易碎点

- 多个用例靠轮询等待状态接口就绪、回退文件落盘或监听端口关闭；超时与机器负载相关，慢机上可能偶发超时。
- 真内核冒烟依赖本机平台二进制、Windows PowerShell 7 / Unix bash、文件权限与符号链接行为。
- `wrapper.smoke` 的 keep-awake 生效断言与 `dirs` 的盘符根断言只在 Windows 执行，其它平台覆盖不到这些分支。
- `panel-config`、`picker-theme`、`browser-compat` 使用 VM 与自建 DOM/React 近似层，不是真实浏览器；手工焦点、真实键盘事件、CSS 布局/对比度、真实软键盘/缩放下的可视视口与移动端 ArkWeb 预览仍需设备验收。
- `panel-config` 与 `picker-theme` 会读取 `client.js` 的源码片段或字符串（DICT、CSS 规则、类名、文案），改这些结构时需同步更新断言。
- `config-api` 的默认 mock core 复刻了内核配置 API 的响应与失败模式；改真实内核契约后必须改 mock，并用 `DSH_RC_REAL_CORE` 跑真内核用例防止漂移。
- 真实内核必须由当前 `core/` 重建；只跑默认 mock 用例不能证明重建后的内核可启动或可回滚。

## 改哪里跑哪些测试

| 改动位置 | 至少运行 |
|---|---|
| `relay.js` 宿主生命周期、路由或 QR | `node --test test/wrapper.smoke.test.mjs test/wrapper.compat.test.mjs`，再跑 `npm test` |
| `relay.js` 配置路由、回滚、访问码或诊断转发 | `node --test test/config-api.test.mjs`；改内核契约时设 `DSH_RC_REAL_CORE` 再跑 `npm test` |
| `client.js` 面板、i18n、诊断或弹窗 | `node --test test/panel-config.test.mjs`；改共享顶层代码时加 `browser-compat` |
| `client.js` 目录选择器或 `lib/dirs.js` | `node --test test/dirs.test.mjs test/picker-theme.test.mjs test/wrapper.smoke.test.mjs` |
| `client.js` 移动消息换行 | `node --test test/mobile-newline.test.mjs`，再跑 `npm test`；验证实际编辑器换行节点、光标、撤销与发送按钮 |
| `client.js` 顶层兼容层或 module loader | `node --test test/browser-compat.test.mjs test/panel-config.test.mjs test/picker-theme.test.mjs` |
| `lib/pages.js` 管理页模板 | `node --test test/wrapper.smoke.test.mjs` |
| `core/src/` 或 Rust 内核 | 重建本机内核；`npm run test:rust`；`npm test`，再用重建内核设 `DSH_RC_REAL_CORE` 复跑 |
| `package.json` 清单、依赖或 scripts | `node --test test/wrapper.compat.test.mjs` 与 `npm test`；清单变化同时核对本表 |
| `docs/`、`scripts/`、`test/`、`examples/` 文档 | `node scripts/check-doc-links.mjs`；无需为此跑浏览器或隧道用例 |
