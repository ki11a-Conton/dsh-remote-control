# dsh-remote-control — 维护索引

本文件随会话自动注入，只放全局规则、仪表盘与文档地图；细节都在链接的单一 home。

## 全局规则

- **单一 home**：同一事实只维护一处；改代码或契约前先按下文文档地图找同步点。文档写作与引用规则见 [docs/AGENTS.md](docs/AGENTS.md)。
- **先读架构**：跨模块、鉴权、配置事务、代理、隧道或兼容层改动，先读 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 的不变量与防错清单。
- **配置唯一源**：字段、默认值、生效分类、契约常量、状态文件与本机管理接口只在 [docs/CONFIG.md](docs/CONFIG.md)。
- **预编译内核**：改 `core/` 后必须重建并提交 Windows/Linux 两个内核；Windows 只能用 GNU 工具链，禁止依赖 `VCRUNTIME140.dll` 的构建。规则见 [core/AGENTS.md](core/AGENTS.md)。
- **直接加载入口**：`relay.js` 与 `client.js` 由 DSH 直接加载，无打包/转译；兼容层与单文件边界见 [docs/NODE-HOST.md](docs/NODE-HOST.md)。
- **外发不可逆**：`scripts/release.mjs` 真实运行会推 tag、发 GitHub Release；必须先 `--dry-run` 并取得维护者明确授权。规则见 [scripts/AGENTS.md](scripts/AGENTS.md)。
- **安全红线**：真实访问码、配对 token、设备 Cookie、隧道凭据、私钥与用户配置不得进入仓库、文档、日志或公开对话。

## 常用命令

| 用途 | 命令 |
|---|---|
| Node 套件（9 个文件） | `npm test` |
| 含可选真内核用例 | 先设 `DSH_RC_REAL_CORE` 指向本平台 `bin/` 内核，再运行 `npm test` |
| Rust 单元测试 | `npm run test:rust` |
| 重建内核到 `bin/` | `npm run build:rust`（Windows 工具链见 [scripts/README.md](scripts/README.md)） |
| 文档链接/锚点/围栏全量检查 | `node scripts/check-doc-links.mjs` |
| 入口语法快检 | `node --check relay.js` · `node --check client.js` |

`DSH_RC_REAL_CORE` 会额外启用 4 个真实内核配置 API 用例；不设置时这 4 个用例显示 skip，其余 Node 用例照常运行。环境变量与逐文件覆盖见 [test/README.md](test/README.md)。

## 验证快照

- 2027-01-02，v3.7.5 设备面板访问（`panelAccess`，未发版，下一版本待定）：
  - 本机用 MinGW-w64（MSYS2 `mingw-w64-x86_64-gcc`）重建 Windows GNU 内核；Rust `cargo test --release`：148 passed / 0 failed（含旧状态文件只写 `admin` 键与新旧键并存时的读取、面板白名单与反斜杠/点段拒绝（`\status` 曾可绕过白名单，已修）、两文件合并取较新面板时间戳与平手规则、删除墓碑与跨 home 遗留过滤、状态目录与状态文件的来源信任（`cfg(unix)` 用例本机不执行，靠 `cargo check --target x86_64-unknown-linux-musl --all-targets` 保证编译）、旧共享临时目录在两平台都不进候选、符号链接 home 解析后判定、`DSH_HOME` 为普通文件时回退、写盘失败不报成功）。每一道门禁都做过「删掉即变红」的实测；用例只写 `random_b64url` 生成的临时目录，不碰真实 `<temp>/dsh-remote-control` 或 `~/.dsh`。
  - 把 `DSH_REMOTE_CORE` 与 `DSH_RC_REAL_CORE` 都指向本轮新内核后 `npm test`：106 项，106 passed / 0 failed / 0 skipped（含真内核 `whoami`、面板白名单放行、路径穿越拒绝、改面板开关与启动时合并遗留回退状态，面板开关交互、当前设备不自断与页脚；本机符号链接用例本次可执行，因此没有上一条快照里的 1 skipped）。
  - Windows `bin/dsh-remote-core.exe` 已重建替换并在宿主上实测：`/status` 出 `devices[].panelAccess` 且不再有 `admin` 键，旧状态文件的 `admin:true` 经读别名迁移为 `panelAccess:true`，`POST /device-panel` 切换生效，旧路由 `/device-role` 返回 404。
  - Linux `bin/dsh-remote-core-linux-x64` 由本机用 `x86_64-unknown-linux-musl` 交叉编译为静态 ELF（无 `PT_INTERP`）；维护者已在 Debian 12 上用该产物跑通主流程（配对、白名单、路径拒绝、宿主与迁移集成），本轮修掉了 3 处测试自身的大小写夹具问题、keep-awake 的平台断言，以及 `DSH_HOME` 为文件时的 ENOTDIR 语义。发版前仍需在 Linux 上复跑一次全量。
  - 文档 435 链接 / 26 文件通过；`node --check` 与 `git diff --check` 通过。
- 2026-12-31，v3.7.5 访问码弹窗预填修复：
  - Windows GNU 与 Debian 12 双平台重建，隔离启动 `ready=true`、`version=3.7.5`；Rust 各 110 passed / 0 failed。
  - 带新内核的 Node 全量：101 项，100 passed / 0 failed / 1 skipped（Windows 符号链接），包含面板旧码预填和原有目录/换行回归。
  - 文档 428 链接 / 26 文件、语法和 diff 检查通过；`npm pack --dry-run --json` 验证发布清单。
- 2026-12-30，v3.7.4 发布产物修正：
  - Windows GNU 与 Debian 12 两个平台内核重建，隔离启动均为 `ready=true`、`version=3.7.4`；Rust 各 110 passed / 0 failed。
  - 带新内核的 Node 全量：101 项，100 passed / 0 failed / 1 skipped（Windows 符号链接）；包含目录选择器、打包与手机换行回归。
  - `npm pack --dry-run --json`：69 个文件，包含 `lib/dirs.js` 与 `lib/pages.js`；文档 428 链接 / 26 文件通过，语法与 diff-check 通过。
- 2026-12-30，基线 `f48261b` + 本轮远程目录选择器最小修复：
  - `node --test test/picker-theme.test.mjs`：19 passed / 0 failed。
  - `node --test test/dirs.test.mjs test/wrapper.smoke.test.mjs`：9 passed / 0 failed。
  - `npm test`（未设 `DSH_RC_REAL_CORE`）：100 项，96 passed / 0 failed / 4 skipped（跳过的是可选真内核配置 API 用例）。
  - 设 `DSH_RC_REAL_CORE` 指向本机 `bin/dsh-remote-core.exe` 后 `npm test`：100 passed / 0 failed / 0 skipped。
  - `node scripts/check-doc-links.mjs`：`checked 429 local links across 26 files` / `ALL LINKS/ANCHORS OK`（exit 0）；`git diff --check` 通过，改动文档为 UTF-8 无 BOM、LF。
- 2026-12-30，v3.7.3 移动消息换行适配：
  - `npm test`（设置 ASCII 临时路径的 `DSH_RC_REAL_CORE`）：94 项，93 passed / 0 failed / 1 skipped（Windows 符号链接）。
  - Windows GNU 与 Debian 12 重建内核，Rust 各 110 passed / 0 failed。
  - 隔离 Chromium 手机视口加载安装宿主实际 Lexical：Enter 生成换行节点、不触发发送，段落输入、撤销、光标中间换行和发送按钮通过；不等价真实手机输入法验收。
  - 文档链接 427 / 25 通过，入口语法与 `git diff --check` 通过。
- 2026-12-30，基线 `main` = `7956398`（v3.7.2）+ 本轮文档网络与测试模块外移：
  - `npm test`：84 个用例，80 passed / 0 failed / 4 skipped（跳过的是可选真内核用例）。
  - 设 `DSH_RC_REAL_CORE=bin/dsh-remote-core.exe` 后 `npm test`：84 passed / 0 failed / 0 skipped。
  - `npm run test:rust`：110 passed / 0 failed。
  - `node --check relay.js`、`node --check client.js`、`node --check scripts/check-doc-links.mjs`：通过。
  - `node scripts/check-doc-links.mjs`：`checked 427 local links across 25 files` / `ALL LINKS/ANCHORS OK`（exit 0）。
- 自动化测试是 VM/进程级回归，替代不了真机浏览器：ArkWeb 文本/PDF 预览、手机高倍缩放 PDF、远程目录选择器交互仍需对应设备人工验收。

## 待办

- [ ] 写盘失败目前只对面板接口（`/device-panel`）返回 503：`/revoke` 与配对仍静默吞掉状态写失败（既有行为），撤销写不进磁盘时重启会让设备复活。
- [ ] 两个 DSH home 共用同一插件安装目录、且同时处于回退期时，仍会写同一份 `.runtime` 活动状态并互相覆盖；标记只过滤遗留文件，根治需按 home 指纹拆分文件名。
- [ ] Windows 侧不解析 ACL：隔离依赖 `%LOCALAPPDATA%` 按用户划分（回退已从 `%TEMP%` 迁走）；祖先目录被并发替换的 TOCTOU 窗口仍在，叶文件已按句柄校验（Unix `O_NOFOLLOW` + fstat）。
- [ ] Linux 内核只在 Windows 上交叉编译（`x86_64-unknown-linux-musl`，静态 ELF）；维护者已在 Debian 12 上跑通主流程，发版前需在 Linux 上复跑一次验证快照里的命令（含 `#[cfg(unix)]` 的状态目录信任用例）。
- [ ] 自动化配套：当前无本地 pre-commit 钩子与只读 CI；`package-lock.json` 未跟踪且内容陈旧；无 `.node-version`、lint/format 配置。补齐前需维护者确认范围。
- [ ] 大文件治理：按[拆分决策](.agents/notes/2026-12-30-large-files-modularity.md)暂不跨文件拆生产代码；新增或修改的函数保持 ≤50 行，触碰既有超限函数时原位提取子函数并补测试（例外：词典、CSS、模板数据字符串与必须源码自包含的兼容层函数）。

## 活跃坑

- `core/src/main.rs` 的 `mod auth;` 必须保持在模块列表最后；`cargo test` 通过不代表 release 二进制能启动，调整模块后必须实际启动一次内核（见 [core/AGENTS.md](core/AGENTS.md)）。
- Windows 上运行中的 `dsh-remote-core.exe` 会锁住 `bin/` 文件；替换或重建预编译内核前先停核心，本机插件宿主会拉起子进程，重载插件即可恢复。
- `client.js` 作为单文件浏览器 top-level 代码直接下发；兼容 IIFE 必须在 `__ModuleLoader__.load` 之前执行，`installDshLegacyApis` 必须保持源码自包含，以便 `.toString()` 注入 module Worker。
- `scripts/release.mjs --dry-run` 仍会 fetch 并执行全部校验（`--skip-fetch` 只跳过 fetch）；真实运行会推 tag 并创建 GitHub Release。

## 文档规则

- 根 README 只做用户门面：不写实现细节、测试命令或维护者文档清单；架构/配置/模块内容下沉后只留指针，仅保留一行指向 [AGENTS.md](AGENTS.md) 的维护者地图入口。
- 写文档遵守 [docs/AGENTS.md](docs/AGENTS.md)：保留事实单一 home、占位符不含真实凭据、一句一行、禁复杂 ASCII 图、UTF-8 无 BOM + LF、相对链接。
- 新增、改名或移动文档时同步更新本文件的文档地图；面向用户的文档另外同步 [docs/README.md](docs/README.md) §7，并运行 `node scripts/check-doc-links.mjs`。
- 事实源分工：配置/状态/API → [docs/CONFIG.md](docs/CONFIG.md)；通用部署规则 → [docs/README.md](docs/README.md)；各入口只写特有内容 → `docs/01`–`04`；升级与回退 → [docs/UPGRADING.md](docs/UPGRADING.md)；设计为什么 → [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)；文件是什么/改哪 → 各目录 README；决策与依据 → [.agents/notes/](.agents/notes/README.md)。

## 文档地图

- 用户：根 [README.md](README.md) → [部署总览](docs/README.md) → 入口手册 `docs/01`–`04`；[升级与迁移](docs/UPGRADING.md)；[配置与状态参考](docs/CONFIG.md)。
- 设计：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)（决策、数据流、契约、防错清单）。
- Node 宿主与浏览器端：[docs/NODE-HOST.md](docs/NODE-HOST.md)（`relay.js`、`client.js`、`lib/`、`locale/`、`package.json`、`cordis.patch.yml`）。
- Rust 内核：[core/README.md](core/README.md)（模块手册）· [core/AGENTS.md](core/AGENTS.md)（规则层）。
- 脚本与发布：[scripts/README.md](scripts/README.md) · [scripts/AGENTS.md](scripts/AGENTS.md)。
- 测试：[test/README.md](test/README.md)（覆盖映射）· [test/AGENTS.md](test/AGENTS.md)（编写约束）。
- 示例模板：[examples/README.md](examples/README.md) · [examples/AGENTS.md](examples/AGENTS.md)。
- 文档规则：[docs/AGENTS.md](docs/AGENTS.md)。
- 决策与依据：[.agents/notes/README.md](.agents/notes/README.md) · [.agents/notes/AGENTS.md](.agents/notes/AGENTS.md)（不逐篇列清单）。
- 贡献流程：[CONTRIBUTING.md](CONTRIBUTING.md)。
