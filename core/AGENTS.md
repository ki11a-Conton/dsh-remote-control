# core/ — 规则层

继承根规则，见 [../AGENTS.md](../AGENTS.md)；本目录的文件职责、依赖与改动路由见 [README.md](README.md)。

## 模块与构建

- [src/main.rs](src/main.rs) 的 `mod auth;` 必须保持在模块列表最后：模块声明顺序影响 codegen-unit 布局，在 x86_64-pc-windows-gnu（rust-lld）下提前声明会产出 `main` 运行前即 STATUS_ACCESS_VIOLATION 退出的二进制（依据见 main.rs 内注释）。
- 调整模块、模块顺序或新增模块后，必须实际启动一次内核验证；`cargo test` 通过不代表二进制可启动（依据：上述崩溃只出现在链接后的产物；另见根 [AGENTS.md](../AGENTS.md) 活跃坑）。
- 不新增 `lib.rs` 或第二入口；新模块只在 `main.rs` 声明，跨模块共享用 `pub(crate)` 项与 `crate::App`（依据：当前无 lib.rs 的单二进制结构）。
- 修改 Rust 后必须用仓库 GNU 工具链重建并提交 Windows 与 Linux 两个预编译内核；Windows 严禁 MSVC 工具链或 `VCRUNTIME140.dll` 依赖；构建参数、产物命名与发布校验只认 [../scripts/README.md](../scripts/README.md)。

## 运行时契约

- stdout 只允许输出一行 ready JSON，且只在全部启动事务完成后输出；诊断、告警、错误一律走 stderr；启动路径不得新增 `println!`（契约见 [../docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md)）。
- 锁顺序固定为 `power.inner → config_lock → runtime`，不得反向取锁；运行时快照的 `config` 与 `public_entries` 只能经 `install_runtime` 原子成对替换（依据与防错清单见 [../docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md)）。
- `DSH_REMOTE_UPSTREAM` 只是运行时回退，永不写回配置文件；`upstream` 的持久值只来自配置（见 [../docs/CONFIG.md](../docs/CONFIG.md)）。
- 凭证不变量：配对 token 为 32 字节随机且使用后立即轮换；设备 secret 仅存哈希；admin API 只认 `x-dsh-core-secret`；`/access-code` 写接口响应只返回元数据，不回显访问码值，配置视图不含访问码。

## 配置存储

- 配置存储是单写者：无效文档绝不覆盖；已有文档的字段写入必须经 `commit_patch`（baseRevision CAS、`backups/config-<ts>.json` 备份、回读校验、未知键保留），首次创建走 `write_new_document`，`apply` 的旧文档规范化走 `canonicalize_for_apply`（同样带备份与回读校验；缺失重建不带备份但保持 create-new 语义）；`hkTunnelScript` / `hkTunnelPwsh` 保持读兼容，写回时迁移为规范键（字段语义见 [../docs/CONFIG.md](../docs/CONFIG.md)）。
- 安全模式零派生写：配置整份无效时只在内存使用默认值，只把损坏原文另存为原样参考副本（不参与启动、不再被内核改写，不是文件只读位；配置目录与可写目录都不可写时可能不生成；副本路径只写 stderr 日志，`/status` 与 ConfigView 不返回）；不生成访问码、不采纳 keep-awake override、不写状态文件、不持久化状态（见 [../docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md)）。
- Node relay 对配置只持 opaque 字节做失败重启回滚，不解析、不改写字段；内核与 Node 的写入/回滚边界见 [../docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md)。
- 新增或调整配置字段时，同步 `ALL_FIELDS`、`RESTART_FIELDS`、`EDITABLE_FIELDS`、`KNOWN_CONFIG_KEYS` 与 [../docs/CONFIG.md](../docs/CONFIG.md)（依据：这些常量决定比较、重启分类、可写白名单与未知键判定）。

## 测试与文档

- 新增测试放各文件内嵌的 `#[cfg(test)] mod tests` 或 `src/<模块>/tests.rs` 子模块，不插进生产函数之间；`config_store` 与 `config_api` 已采用子模块结构。
- 新增或修改的函数保持 ≤50 行；既有超限函数不得继续增长，触及时在原文件内提取纯子函数并补测试；例外是 CSS、词典、模板数据等非逻辑常量与必须源码自包含的兼容层函数（依据：[大文件治理决策](../.agents/notes/2026-12-30-large-files-modularity.md)，根 [AGENTS.md](../AGENTS.md) 待办同条）。
- 改不同模块该同步哪些文档、该跑哪些测试与产物，按 [README.md](README.md) 的“改动影响路由”执行。
- 配置字段、默认值、生效分类、状态文件与本机管理接口只在 [../docs/CONFIG.md](../docs/CONFIG.md) 维护；设计原因与不变量只在 [../docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md) 维护；本目录双件不复制字段表。
