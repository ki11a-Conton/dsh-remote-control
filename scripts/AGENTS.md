# scripts/ — 规则层

继承根规则，见 [../AGENTS.md](../AGENTS.md)；本目录文件职责与命令见 [README.md](README.md)。

## 目录与改动规则

- `package.json` 的 `scripts` 与 `files` 和本目录耦合：新增、改名或删除脚本时同步两处。
- 不提交 `core/target/`、`tmp/`、`.test-tmp*` 与日志；构建产物只提交 `bin/` 下受跟踪的内核。
- 脚本统一 UTF-8 无 BOM、LF；`.sh` 保留 shebang 与可执行位，`.ps1` 需要时保留 `#requires -Version 7.0`。
- 改 CLI 参数或环境变量（`DSH_PWSH`、`DSH_CARGO`、`DSH_RUST_HOME`、`DSH_DLLTOOL_SHIM_DIR`、`DSH_REAL_DLLTOOL`、`CARGO_HOME`）时，同步 [README.md](README.md) 及引用它的开发或部署文档。
- 除 `install-rust.ps1` 与 `release.mjs` 外，脚本自身不发起网络请求；首次 Cargo 构建的依赖下载由 Cargo 负责。
- 不新增打印密钥、token、私钥或本机绝对路径的输出；示例只用占位符。
- 改文档后运行 `node scripts/check-doc-links.mjs`；脚本递归校验全部文档网络的相对链接、锚点与围栏配对。

## 工具链规则

- Windows 工具链逻辑只维护在 `rust-env.ps1`；`build.ps1` 与 `test-rust.ps1` 只 dot-source 并调用它，二者行为保持一致。
- `build-rust.mjs` 与 `run-rust-tests.mjs` 只做跨平台转发；Windows 转 `.ps1`，Unix 直接调用 `DSH_CARGO` 或 `cargo`，不复制工具链判断。
- 非 ASCII 路径的 `rust-lld` 与 dlltool shim 逻辑属于 `rust-env.ps1`；不要另写一套或绕过 `DSH_DLLTOOL_SHIM_DIR`、`DSH_REAL_DLLTOOL`。
- `dlltool-shim.mjs` 只由 rustc 通过生成的 `dlltool.cmd` 间接调用，不作为手工构建入口。
- 不跳过工具链、构建、测试或发布校验；失败时修复环境或代码后重跑。

## 发布规则

- `release.mjs` 真实运行是不可逆外发：会打 annotated tag、推送 tag 到 `origin`，并调用 `gh release create` 上传源码包。
- 真实运行前必须先执行 `--dry-run`，并由维护者明确授权。
- `--dry-run` 仍会执行 `git fetch origin main`（除非 `--skip-fetch`）及全部本地校验；它只打印将创建的 tag、源码包名与 Release 正文，不创建 tag、不 push、不创建 Release。
- 真实发布仍要求干净工作区、当前分支 `main`、`HEAD == origin/main`、版本入参与 `package.json` 及 `core/Cargo.toml` 一致，以及两个 `bin/` 内核已提交且磁盘与 `HEAD` 一致。
- 发布仍校验 Windows 内核的 `MZ` 与 Linux 内核的 `ELF` 魔数；不得跳过或弱化以上任一项。
- 发布说明沿用旧规范：`--notes <file>` 写 2–3 句升级提示，并附实际 tag 的 `docs/UPGRADING.md` 绝对链接；先用 `--dry-run` 预览，沿用现有 `release.mjs`，不为发版说明改脚本（格式见 [README.md](README.md) 发版 runbook）。
- 失败后不要手动删除已推送的 tag 或已创建的 Release；停止并交由维护者处理。
- 发布脚本不运行测试、不重建内核；发版前按 [README.md](README.md) 的 runbook 完成验证。
