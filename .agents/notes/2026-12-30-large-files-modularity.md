# 决策：超大文件治理与拆分边界（2026-12-30）

状态：生效

## 问题

- 仓库存在多个超大文件，需要判断哪些拆分、哪些保持单文件，以及不拆时用什么约束防止继续膨胀。

## 体量证据（测试外移前基线）

- `client.js`：6073 行 / 322 KB，其中约 24% 是词典与 CSS 数据字符串；由 DSH 直接 top-level 加载，无打包、无 import；兼容层 `installDshLegacyApis` 依赖 `toString` 自包含注入 Worker；Panel 约 2248 行，共享 90 个嵌套函数、24 个 `useState` 与 31 个 `useRef`。
- `relay.js`：2002 行，主体 `apply` 约 1664 行，单个闭包共享并发与回滚状态。
- `core/src/config_api.rs`：2591 行，其中 1405 行是测试；`core/src/config_store.rs`：2314 行，其中 833 行是夹在文件中部的测试。
- `test/panel-config.test.mjs`：2032 行；`test/config-api.test.mjs`：1609 行；两者共享高内聚的测试 harness。
- 反例：`core/src/request.rs` 904 行，生产代码最大函数 35 行，体量大但无需拆分。

## 决策

- 生产代码现在不拆：`client.js`、`relay.js`、大测试文件与其余 Rust 模块保持单文件。
- 只做纯测试文件整理：`config_api.rs` 与 `config_store.rs` 已有的 `#[cfg(test)] mod tests` 外移到 `core/src/config_api/tests.rs` 与 `core/src/config_store/tests.rs`，不改生产符号与接口。
- 拆分边界写入文档分区：`docs/NODE-HOST.md` 记根级 Node 模块的单文件边界，`core/README.md` 记 Rust 模块职责。
- 函数预算：新增或修改的函数不超过 50 行；既有超限函数不继续增长，被触及时原位提取子函数并补测试；词典、CSS、模板数据字符串与必须自包含的兼容层函数例外。
- 回归守护：改动以现有 Node/Rust 全量测试守门；相关规则写入 `docs/NODE-HOST.md`、`core/AGENTS.md` 与根 `AGENTS.md`。

## 替代方案（强制）

- **全量拆 `client.js` / `relay.js` 为多文件 ESM**：需要新的构建或模块加载机制并重写 VM 测试，破坏 Worker 自包含与共享闭包，制造假模块，风险高。
- **拆大测试文件**：共享 harness 外提成本高，`node:test` 已按文件级并行，收益低。
- **生产 Rust 按行数拆 `config_api` / `config_store` / `auth`**：三者共享 `App` 锁与事务，回归风险大于导航收益；只外移测试模块风险最低。

## 影响

- 测试外移让原始行数下降，但认知复杂度仍在 Panel 与 `apply` 闭包内，必须遵守函数预算，不把“文件变小”当成治理完成。
- 测试外移不改变行为，合并后需重建/重跑现有 Node 与 Rust 全量测试验证。

## 未来触发条件

- `client.js` 等：DSH 提供标准模块图、引入打包，或出现第二个调用方。
- `relay.js`：配置控制器需要独立复用，或出现多作者冲突。
- Rust 生产部分：再显著膨胀，或出现独立 owner。
- 测试文件：定位困难或合并冲突成为实际痛点。
