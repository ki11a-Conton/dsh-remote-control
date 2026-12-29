# 决策：建立分层文档网络（2026-12-30）

状态：生效

## 问题

- 仓库原有 8 份文档、约 1680 行：根 `README.md`、`CONTRIBUTING.md`、`docs/README.md`、`docs/01`–`04`、`docs/UPGRADING.md`。
- 没有根 `AGENTS.md`、`docs/ARCHITECTURE.md`，也没有 `core/`、`scripts/`、`test/`、`examples/` 与 `.agents/notes/` 的目录双件，改一处查不到该同步哪里。
- 根 `README.md` 越界承载配置字段与本机管理接口；`CONTRIBUTING.md` 越界承载架构与模块清单，且清单已经漂移（漏 `config_api.rs`、`config_store.rs`、`power.rs`、`lib/dirs.js`）。
- 多份用户手册各自重复配置生效规则、端口回退与 `tunnel.active` 语义，同一事实有多个 home，改动时互相打架。

## 决策

- 采用 maintenance-flow 的 tier-layering：每层职责互斥，同一事实只有一个 home，跨层用相对链接指针。
- 根 `README.md` 只留门面与用户指针；根 `AGENTS.md` 承载仪表盘、全局规则与文档地图。
- `docs/ARCHITECTURE.md` 只写设计不变量；`docs/CONFIG.md` 是配置字段、状态文件与本机管理接口的唯一 home。
- `docs/NODE-HOST.md` 记录根级 Node 模块（`relay.js`、`client.js`、`lib/`、`locale/`、`package.json`、`cordis.patch.yml`）。
- `docs/README.md` 保留部署总览的路径与标题编号，兼容外部引用与既有 `#锚点`。
- `core/`、`scripts/`、`test/`、`examples/` 各建 `AGENTS.md` + `README.md` 双件；`docs/AGENTS.md` 写文档规则。
- `.agents/notes/` 记录决策与依据；`scripts/check-doc-links.mjs` 递归发现并校验整个文档网络的相对链接、锚点与围栏配对。

## 替代方案（强制）

- **A 保持现状只补缺**：不解决根本问题——多个 home 重叠与手写清单漂移会继续发生。
- **B 把 `docs/README.md` 改名 `DEPLOY` 并做纯 `docs/` 索引**：破坏已公开的部署手册路径和大量既有 `#锚点`，给外部 Agent 模板带来断链，收益小。
- **C 把全部用户手册大重写去重**：风险高，且超出建立文档网络的范围；先用指针收口已知冲突，手册逐本收敛留待后续。

## 影响

- 根 `README.md` 保留 `#配置说明`、`#本机管理接口` 等常用旧锚点的指针节；其余标题按门面重排，不承诺兼容全部旧锚点。外部引用部署总览的路径与编号锚点不变。
- 后续新增、改名或移动的文档需登记到根 `AGENTS.md` 的文档地图（面向用户的文档另登记到 `docs/README.md` §7），并跑 `node scripts/check-doc-links.mjs`。
- 未做的技术债（CI、本地钩子等）留待维护者确认，不随本次建网一并引入。
