# scripts/ — 构建、测试与发布手册

- 职责：构建 Rust 内核、运行 Rust 单元测试、检查文档链接、发布 GitHub Release。
- 使用约束与红线见 [AGENTS.md](AGENTS.md)；根规则见 [../AGENTS.md](../AGENTS.md)。
- 相关手册：[架构说明](../docs/ARCHITECTURE.md)、[配置参考](../docs/CONFIG.md)、[测试手册](../test/README.md)、[Rust 内核手册](../core/README.md)。
- 危险级别口径：低 = 只读或可丢弃构建产物；中 = 覆盖 `bin/`、联网安装或修改本机工具链；高 = 不可逆外发。

## 入口速查

| 命令 | 实际入口 | 说明 |
|---|---|---|
| `npm test` | `node --test` 后跟 9 个测试文件 | 直接执行 Node 测试，不调用 `scripts/` 文件 |
| `npm run test:rust` | `scripts/run-rust-tests.mjs` | 运行 `core/` 内嵌的 Rust 单元测试，不是 Node 测试 |
| `npm run build:rust` | `scripts/build-rust.mjs` | 重建本机内核并写入 `bin/` |
| `node scripts/check-doc-links.mjs` | `scripts/check-doc-links.mjs` | 只读校验文档网络 |
| `node scripts/release.mjs <version> [--dry-run]` | `scripts/release.mjs` | 校验并发布 GitHub Release |

- `npm scripts` 只对应 3 个 Node 入口：`test` 直接 `node --test` 显式列出 9 个文件，`test:rust` 调 `run-rust-tests.mjs`，`build:rust` 调 `build-rust.mjs`。
- `build.sh` 与 `test-rust.sh` 是 Unix 手工入口，未被任何 npm script 调用。
- `build-rust.mjs` 在 Unix 直接调用 Cargo 并复制产物，不转调 `build.sh`。
- 正常使用插件不需要重建内核；仓库已带 Windows 与 Linux 预编译内核。

## 推荐开发路径

1. 安装 Node.js ≥ 22 并运行 `npm install`；运行时依赖为 `qrcode`，测试另需 devDependency `ws`。
2. 只改 Node、浏览器端或文档时，按 [../test/README.md](../test/README.md) 选择测试；改文档后运行 `node scripts/check-doc-links.mjs`。
3. 从源码构建时，Windows 先准备 PowerShell 7、`x86_64-pc-windows-gnu` Rust 工具链与 MinGW-w64；Linux/macOS 准备 stable Rust 与 `gcc`/`cc`。
4. Windows 可用 `pwsh -NoProfile -File scripts/install-rust.ps1` 安装 Rust GNU 工具链；脚本不安装 MinGW-w64。
5. 运行 `npm run build:rust` 重建本机内核，再运行 `npm run test:rust` 与 `npm test`。
6. 提交内核前确认本机平台产物与源码一致；发布要求 Windows 与 Linux 两个 `bin/` 内核都已提交。

```powershell
npm install
npm run build:rust
npm run test:rust
npm test
node scripts/check-doc-links.mjs
```

- 首次 Cargo 构建可能需要联网下载依赖；缓存就绪后的构建不依赖网络。
- Windows 构建只产出 `bin/dsh-remote-core.exe`；Linux 构建产出 `bin/dsh-remote-core` 与 `bin/dsh-remote-core-linux-x64`。
- 本机没有 Linux 时，可用 `cargo build --release --target x86_64-unknown-linux-musl`（链接器用 rust-lld）交叉产出静态 ELF 并复制为 `bin/dsh-remote-core-linux-x64`；该产物必须在真实 Linux 上实测一次才能发版。

## 脚本职责

| 脚本 | 触发方式与平台 | 职责与前置 | 产物与副作用 | 联网 | 危险级别 |
|---|---|---|---|---|---|
| `build-rust.mjs` | `npm run build:rust`（可加 `-- --debug`）；Windows 与 Unix | 跨平台构建：Windows 用 `DSH_PWSH`（默认 `pwsh`）转调 `build.ps1`；Unix 用 `DSH_CARGO`（默认 `cargo`）在 `core/` 执行 `cargo build`。前置 Node；按平台需要 Cargo 或 PowerShell 7 与工具链。 | 覆盖 `bin/` 内核；Unix 复制 `core/target/<profile>/dsh-remote-core` 为 `bin/dsh-remote-core` 与 `bin/dsh-remote-core-<platform>-<arch>` 并 `chmod 755`；同时产生 `core/target` 等构建产物。 | 脚本自身不联网；Cargo 首次构建可能拉依赖。 | 中 |
| `build.ps1` | 手工 `pwsh -NoProfile -File scripts/build.ps1 [-Debug] [-RustupHome <dir>] [-DlltoolShimDir <dir>]`；仅 Windows | dot-source `rust-env.ps1` 取得环境后执行 `cargo build [--release]`。前置 PowerShell 7、GNU 工具链、MinGW-w64。 | 只复制 `bin/dsh-remote-core.exe`；创建 `core/target`、`tmp` 与临时 shim 文件；修改当前 PowerShell 进程环境。 | 脚本自身不联网；Cargo 首次构建可能拉依赖。 | 中 |
| `test-rust.ps1` | 手工 `pwsh -NoProfile -File scripts/test-rust.ps1 [-Debug] [-RustupHome <dir>] [-DlltoolShimDir <dir>]`；仅 Windows | 与 `build.ps1` 共用 `rust-env.ps1`，在 `core/` 执行 `cargo test --release`（`-Debug` 时用 debug）。 | 只写 `core/target`、`tmp` 与临时 shim；不修改 `bin/`；修改当前进程环境。 | 脚本自身不联网；Cargo 首次构建可能拉依赖。 | 低 |
| `rust-env.ps1` | 被 `build.ps1`、`test-rust.ps1` dot-source；不独立运行；仅 Windows | `Initialize-RustBuildEnv -PluginRoot <repo>` 创建并设置构建环境，查找 `cargo.exe`。前置 PowerShell 7、可用 Rust 工具链。 | 创建 `<PluginRoot>` 父目录下的 `tmp/`，以及 `<PluginRoot>/core/target/`；设置 `TEMP`/`TMP`、`NO_PROXY`、`CARGO_TARGET_DIR`、可选 `CARGO_HOME`/`RUSTUP_HOME`/`PATH`；工作区根路径含非 ASCII 字符时配置 `rust-lld`，复制 `dlltool-shim.mjs` 并生成 `dlltool.cmd`，设置 `DSH_REAL_DLLTOOL` 与 `CARGO_ENCODED_RUSTFLAGS`。 | 否 | 中 |
| `dlltool-shim.mjs` | 由 rustc 经 `dlltool.cmd` 间接调用；仅 Windows 非 ASCII 工作区构建 | 把 `-d/--input-def`、`-l/--output-lib` 转为 ASCII basename，必要时在输出目录生成临时 `.def`，再调用真实 `dlltool.exe`。前置 Node、`DSH_REAL_DLLTOOL` 或 PATH 中的 `dlltool.exe`。 | 在构建输出目录生成 import library；需要时生成临时 `.dlltool-*.def`；当前实现在 `try` 内直接 `process.exit()`，`finally` 清理不会执行，临时 `.def` 会留在输出目录；不碰 `bin/`。 | 否 | 低 |
| `build.sh` | 手工 `bash scripts/build.sh [--debug]`；Unix | 参数仅接受 `--debug`；前置 bash、Cargo、`uname`。默认 `cargo build --release`。 | 复制到 `bin/dsh-remote-core` 与 `bin/dsh-remote-core-<os>-<arch>` 并 `chmod +x`；写 `core/target`。 | 脚本自身不联网；Cargo 首次构建可能拉依赖。 | 中 |
| `test-rust.sh` | 手工 `bash scripts/test-rust.sh [--debug]`；Unix | 前置 bash、Cargo；默认 `cargo test --release`，`--debug` 时用 debug。 | 只写 `core/target`；不修改 `bin/`。 | 脚本自身不联网；Cargo 首次构建可能拉依赖。 | 低 |
| `install-rust.ps1` | 手工 `pwsh -NoProfile -File scripts/install-rust.ps1 [-RustupHome <dir>] [-CargoHome <dir>]`；仅 Windows | 下载 `rustup-init.exe` 并安装 minimal `x86_64-pc-windows-gnu` 工具链，`--no-modify-path`。前置 PowerShell 7 与网络；不安装 MinGW-w64。 | 写入 `RustupHome`（默认 `%USERPROFILE%\.rustup`）与可选 `CargoHome`；安装器临时目录在结束时删除；不改 PATH。 | 是，下载安装器与工具链。 | 中 |
| `run-rust-tests.mjs` | `npm run test:rust`（可加 `-- --debug`）；Windows 与 Unix | 跨平台转调 Rust 测试：Windows 用 `DSH_PWSH`（默认 `pwsh`）调 `test-rust.ps1`；Unix 用 `DSH_CARGO`（默认 `cargo`）在 `core/` 执行 `cargo test --release`（`--debug` 时无 `--release`）。前置 Node 与对应工具链。 | 只写 `core/target`、`tmp` 与临时 shim；不修改 `bin/`。 | 脚本自身不联网；Cargo 首次构建可能拉依赖。 | 低 |
| `check-doc-links.mjs` | 在仓库根运行 `node scripts/check-doc-links.mjs`；Node | 递归扫描仓库文档网络（跳过 `.git`、`node_modules`、`tmp`、`bin`、`.runtime`、`core/target`、`examples/logs`、`.test-tmp*` 等忽略目录）的 Markdown，校验行内链接、引用式链接定义、相对目标与锚点，以及反引号/波浪线代码围栏配对；跳过所有外部 URI scheme 链接（如 `http(s):`、`mailto:`、`tel:`、`data:` 等）及 `//`、`?` 开头的目标。前置 Node。 | 只读；输出检查计数与问题；出现 `MISSING FILE`、`BROKEN ANCHOR`、`OUTSIDE REPO` 或 `UNBALANCED FENCE` 时非零退出；不检查换行符或 BOM。 | 否 | 低 |
| `release.mjs` | 在仓库根运行 `node scripts/release.mjs <version> [--dry-run] [--skip-fetch] [--notes <file>]`；Node | 校验版本、分支、远端同步、两个预编译内核及其魔数，生成源码包与 Release 正文；前置干净工作区、已推送的 `main`、已认证的 `gh`。 | dry-run 只 fetch、校验、预览并清理临时目录；真实运行创建 annotated tag、push tag 到 `origin`、用 `gh release create` 上传 zip 与 tar.gz。 | 是，访问 git 远端与 `gh`。 | 高 |

## 关键细节

- `build-rust.mjs` 默认 release，传 `--debug` 时构建 debug；Unix 复制产物后把两个文件名都设为可执行；平台标签取 `process.platform` 与 `process.arch`（`arm64`/`x64` 原样，其它架构保留原值）。
- `build.ps1` 与 `test-rust.ps1` 只做 dot-source、调用 `Initialize-RustBuildEnv` 与执行 Cargo；工具链差异不在这两个脚本里复制。
- `rust-env.ps1` 设置 `TEMP`、`TMP`、`NO_PROXY=*`、`no_proxy=*` 与 `CARGO_TARGET_DIR`；若未设置 `CARGO_HOME` 且 `<PluginRoot>` 父目录存在 `.cargo/`，则复用之。
- `rust-env.ps1` 优先选择 `RustupHome` 下 `stable-x86_64-pc-windows-gnu` 的 `cargo.exe`，其次 `RustupHome/bin`，最后 PATH；并把工具链与 `rustup` 的 bin 目录前置到 PATH。
- 工作区根（`PluginRoot` 的父目录）路径含非 ASCII 字符时，`rust-env.ps1` 要求 `RustupHome` 内有 GNU 工具链与 `rust-lld.exe`，且必须提供 ASCII 的 `DlltoolShimDir`；任何一项缺失都会抛错。
- `rust-env.ps1` 无条件把工作区根、`RustupHome` 与 `CARGO_HOME` remap 成 `C:\dsh-remote-control` / `C:\rust`：release 产物不内嵌本机路径。
- 非 ASCII 判定只检查 `PluginRoot` 的父目录，不检查 `PluginRoot` 自身目录名；放在 ASCII 父目录下的非 ASCII 仓库目录不会触发 `rust-lld`/shim 模式。
- 非 ASCII 模式把 shim 复制到 `DlltoolShimDir`，生成 `dlltool.cmd`，设置 `DSH_REAL_DLLTOOL`，写入带 linker、dlltool 与路径重映射的 `CARGO_ENCODED_RUSTFLAGS`，并移除 `RUSTFLAGS`。
- `dlltool-shim.mjs` 优先用 `DSH_REAL_DLLTOOL` 或 `where.exe dlltool.exe` 定位真实工具；它把工作目录切到输出目录并只把 basename 传给真实 dlltool，以避开 MinGW 的非 ASCII 路径问题。
- `dlltool-shim.mjs` 的临时 `.def` 清理目前不可靠：所有正常退出路径都在 `try` 内调用 `process.exit()`，Node 会跳过 `finally`；需要清理时不要依赖该脚本。
- `build.sh` 与 `test-rust.sh` 不读取 `rust-env.ps1` 的环境设置，也不被 npm 包装器调用；它们是 Unix 手工备用入口。
- `install-rust.ps1` 只装 Rust，不装 MinGW-w64；安装完仍需把 `gcc.exe` 与 `dlltool.exe` 加入 PATH 再构建。
- `check-doc-links.mjs` 递归检查仓库文档网络（被忽略目录除外）的 Markdown 行内链接、引用式定义、锚点与代码围栏配对；外部 URI scheme、`//` 与 `?` 开头的目标跳过；只读，不检查换行符或 BOM，也不参与构建或发布。

## 环境变量

| 变量 | 使用方 | 作用 |
|---|---|---|
| `DSH_PWSH` | `build-rust.mjs`、`run-rust-tests.mjs`（Windows） | 指定 PowerShell 7 可执行文件；未设置时用 PATH 中的 `pwsh` |
| `DSH_CARGO` | `build-rust.mjs`、`run-rust-tests.mjs`（Unix） | 指定 Cargo 可执行文件；未设置时用 PATH 中的 `cargo` |
| `DSH_RUST_HOME` | `rust-env.ps1`、`build.ps1`、`test-rust.ps1`、`install-rust.ps1` | 指定 rustup home；设置后作为 `RUSTUP_HOME`，并优先从中查找 GNU 工具链的 `cargo.exe` 与 `rustc.exe` |
| `DSH_DLLTOOL_SHIM_DIR` | `rust-env.ps1`、`build.ps1`、`test-rust.ps1` | 工作区根路径含非 ASCII 字符时，放置 `dlltool-shim.mjs` 与 `dlltool.cmd` 的 ASCII 可写目录；缺失时该模式直接失败 |
| `DSH_REAL_DLLTOOL` | 由 `rust-env.ps1` 设置，`dlltool-shim.mjs` 读取 | 指向真实 `dlltool.exe`；shim 单独运行时若未设置则用 `where.exe` 查找 |
| `CARGO_HOME` | `install-rust.ps1`、`rust-env.ps1` | 指定 Cargo 缓存目录；`rust-env.ps1` 仅在未设置该变量且工作区父目录存在 `.cargo/` 时复用它 |

- `rust-env.ps1` 还会在当前 PowerShell 进程中设置 `RUSTUP_HOME`、`TEMP`、`TMP`、`NO_PROXY`、`no_proxy`、`CARGO_TARGET_DIR` 与 `PATH`；非 ASCII 模式另设 `CARGO_ENCODED_RUSTFLAGS`。
- 修改上述参数名、默认值或解析优先级时，同步本节、[AGENTS.md](AGENTS.md) 与引用这些变量的开发手册。

## 发版 runbook

1. 确认工作区干净、当前在 `main`、`HEAD == origin/main`，两个 `bin/` 内核已重建并提交，`npm test` 与 `npm run test:rust` 通过。
2. 按下方规范准备可选的发布说明文件；其内容会置于 Release 正文的「本版更新」段。
3. 先执行 dry-run：`node scripts/release.mjs <version> --notes <notes-file> --dry-run`。
4. 核对 dry-run 输出：tag 为 `v<version>` 且指向当前 HEAD，两个源码包名、平台 sha256/size、兼容性与要求段落正确。
5. 由维护者明确授权真实发布后，去掉 `--dry-run` 再运行同一命令。
6. 真实运行会依次创建 annotated tag、推送 tag 到 `origin`、创建 GitHub Release 并上传 zip 与 tar.gz；中途失败时按 [AGENTS.md](AGENTS.md) 处理，不手删已外发对象。

- `<version>` 必须与 `package.json` 和 `core/Cargo.toml` 的原始版本字符串完全一致（不带 `v` 前缀）；脚本自行给 tag 加 `v`。
- `--notes <file>` 的发布说明沿用既有规范：正文写 2–3 句升级提示，并附 `https://github.com/ki11a-Conton/dsh-remote-control/blob/<tag>/docs/UPGRADING.md` 绝对链接（`<tag>` 为占位，发布时替换为实际 tag）；先用 `node scripts/release.mjs <version> --notes <file> --dry-run` 预览。
- 发布说明沿用现有 `scripts/release.mjs`，不要为发版说明修改发布脚本。
- `--skip-fetch` 只用于刚 push 且网络不可达时；它跳过 `git fetch origin main`，但仍比较现有 `origin/main` 与 `HEAD`，并执行全部其它校验。
- `--dry-run` 仍会 fetch 并执行全部校验；它不会执行 `git archive`、创建 tag、push 或调用 `gh release create`，且会删除临时目录。
- 真实运行生成的 zip 与 tar.gz 都从待发布 commit 归档；正文列出各平台内核的大小、sha256 与运行要求，以及自上一 `v*` tag 以来的提交；无历史 tag 时列全部历史。
- 失败处理：tag 推送失败时脚本自行删除本地 tag 并退出；tag 已推送但 `gh release create` 失败时，不要手动删除已推送的 tag 或已创建的 Release，交由维护者处理。
