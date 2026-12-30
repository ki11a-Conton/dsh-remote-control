# 参与开发 — 构建、测试与安全报告

面向修改本仓库的开发者：环境、从源码构建、测试入口、模块导航、提交与安全报告。
用户部署请从 [README.md](README.md) 与 [部署总览](docs/README.md) 开始。
维护者文档地图、全局规则与验证快照见 [AGENTS.md](AGENTS.md)。

## 环境要求

- **Node.js ≥ 22**：运行 `npm test`、打包脚本与宿主包装。
- **Rust 工具链**：仅从源码构建内核或跑 Rust 单元测试时需要。
  - **Windows 10/11 x64**：`x86_64-pc-windows-gnu` 工具链 + MinGW-w64（`x86_64-w64-mingw32-gcc.exe`、`dlltool.exe`，例如 WinLibs）在 `PATH` 中；PowerShell 7（`pwsh`）。
  - **Linux x64**：`x86_64-unknown-linux-gnu`（默认 stable 工具链）+ `gcc` / `cc`；或 `x86_64-unknown-linux-musl` 做静态链接；不需要 PowerShell。
  - 首次构建需要联网下载 Cargo 依赖；Windows 的 `scripts/install-rust.ps1` 只装 GNU rustup 工具链，仍需自行安装 MinGW-w64；Linux 用 rustup 官方脚本即可。
- **依赖**：`npm install` 安装全部依赖；运行时只需要 `qrcode`，测试另需 `ws`。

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

- 跨平台 Node 入口：`npm run build:rust` 与 `npm run test:rust`（Windows 转调 `.ps1`；Linux/macOS 直接调用 `cargo`，并不调用 `.sh` 手工脚本）。
- Windows 脚本支持 `-Debug`、`-RustupHome`、`-DlltoolShimDir`；`--debug` 可经 `npm run build:rust -- --debug` 传给 Node 入口。
- 平台、参数、环境变量、产物命名与副作用见 [scripts/README.md](scripts/README.md)。
- 构建产物在 `core/target/`（已忽略）；Windows 工具链脚本的 `tmp/` 与可选 `.cargo/` 缓存在工作区根（仓库根目录的父目录），不是仓库根内部；细节见 [scripts/README.md](scripts/README.md)。
- 工作区根路径含非 ASCII 时 MinGW `dlltool` 可能失败：优先放纯 ASCII 路径；无法避免时 `rust-env.ps1` 自动改用 `rust-lld` 与 `scripts/dlltool-shim.mjs`，要求指定的 `RustupHome` 内含 GNU 工具链与 `rust-lld.exe`，并提供 ASCII 可写的 `DSH_DLLTOOL_SHIM_DIR`（`RustupHome` 本身通过路径重映射处理，不要求整个目录为 ASCII），详见 [scripts/README.md](scripts/README.md)。

> 改 Rust 前先读 [core/AGENTS.md](core/AGENTS.md)：`core/src/main.rs` 的 `mod auth;` 必须最后声明；调整模块顺序或新增模块后必须重跑 `npm test` 并实际启动内核。
> 改 Rust 后需重建并提交 `bin/dsh-remote-core.exe`、`bin/dsh-remote-core-linux-x64` 两个预编译内核；Windows 内核必须用 GNU 工具链，不得依赖 `VCRUNTIME140.dll`。发布校验与 runbook 见 [scripts/README.md](scripts/README.md)。

## 测试

```powershell
npm run test:rust     # Rust 单元测试：core/src 内嵌 #[cfg(test)]，经 scripts/run-rust-tests.mjs
npm test              # Node 套件：package.json 显式列出的 9 个测试文件
node scripts/check-doc-links.mjs   # 文档网络相对链接、锚点、围栏全量检查
```

- `npm test` 中 `rust-core.smoke`、`wrapper.smoke`、`wrapper.compat` 会启动真实内核；`config-api` 默认用内嵌 mock 内核，另含 4 个可选真实内核用例，需设置 `DSH_RC_REAL_CORE` 指向本平台内核才会运行，否则显示 skip；其余测试为纯 Node/VM 级。
- 逐文件覆盖范围、环境变量、跳过条件与测试编写约束见 [test/README.md](test/README.md) 与 [test/AGENTS.md](test/AGENTS.md)。
- 测试不需要真实 DSH profile、不会安装插件，也不会改动 live 配置；临时目录位于 `os.tmpdir()` 或插件根的 `.test-tmp-*`（已忽略）。

## 模块导航

| 改什么 | 去哪看 |
|---|---|
| 架构决策、数据流、契约、不变量与防错清单 | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| 配置字段/默认值/状态文件/本机管理接口 | [docs/CONFIG.md](docs/CONFIG.md) |
| `relay.js`、`client.js`、`lib/`、`locale/`、`package.json`、`cordis.patch.yml` | [docs/NODE-HOST.md](docs/NODE-HOST.md) |
| Rust 内核 11 个模块的职责、导出、依赖与改动影响 | [core/README.md](core/README.md) |
| 构建/测试/发布脚本与工具链 | [scripts/README.md](scripts/README.md) |
| 9 个 Node 测试文件的覆盖映射 | [test/README.md](test/README.md) |
| 隧道监督脚本与 nginx 反代模板 | [examples/README.md](examples/README.md) |
| 决策与依据记录 | [.agents/notes/README.md](.agents/notes/README.md) |
| 文档写作规则与校验 | [docs/AGENTS.md](docs/AGENTS.md) |

## 提交与 PR

- 提交信息沿用仓库历史风格：`<type>(<scope>): <subject>`（如 `fix(client): ...`、`docs: ...`、`build: ...`）。
- 行为或契约变化与对应文档同步：改一处先找它的单一 home 和引用页（见 [docs/AGENTS.md](docs/AGENTS.md) 与根 AGENTS 的事实源分工）。
- 改 Rust 的提交先重建，并把两个预编译内核一起提交；纯文档/纯测试整理不改变用户可观察行为，不发版、不 bump 版本号。
- 不提交 `remote-control-config.json`、`remote-control-state.json`、`remote-control-url.txt`、`.runtime/`、`examples/logs/`、构建产物或任何真实凭据；`.gitignore` 已排除常见运行时文件与私钥后缀。
- 提交前跑与改动匹配的检查：代码 → 对应模块测试；文档 → 链接校验与行尾检查；配置/契约 → 相邻模块测试与 `npm test`。

## 依赖、供应链与安全报告

- Rust 依赖锁定在 `core/Cargo.lock`；Node 运行时依赖只有 `qrcode`（`ws` 仅测试用）。克隆后建议检查 `npm audit` 与 `cargo audit`。
- 发现安全问题请通过仓库的 GitHub Security Advisory 私下报告，不要直接公开利用细节。
- 不要把真实配置、状态、URL 状态文件、`.runtime/`、Cloudflare 凭据或 SSH 私钥放进仓库；Cloudflare 的 `~/.cloudflared/<UUID>.json` 位于用户目录，不在仓库内。
