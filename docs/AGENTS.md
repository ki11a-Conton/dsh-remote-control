# docs/ — 规则层

继承根规则，见 [../AGENTS.md](../AGENTS.md)。本目录的用户入口是 [README.md](README.md)，文件职责与事实源分工如下。

## 事实源分工

- 配置字段、默认值、生效分类、契约常量、状态与生成文件、重置、本机管理接口：只在 [CONFIG.md](CONFIG.md)。
- 通用部署、安装、配对规则、安全默认值、反向代理要求、给 AI Agent 的部署规范、快速 FAQ：只在 [README.md](README.md)。
- 入口手册 `01`–`04`：只写本入口特有的命令、验证、维护、排障、安全提醒与 Agent 清单；通用规则用链接指回 README/CONFIG，不重抄。
- 升级、兼容承诺、备份恢复与回退、Agent 升级清单：只在 [UPGRADING.md](UPGRADING.md)。
- 设计决策、数据流、不变量、防错清单：只在 [ARCHITECTURE.md](ARCHITECTURE.md)。
- 根级 Node 模块、浏览器端、`lib/`、`locale/`、`package.json` 清单：只在 [NODE-HOST.md](NODE-HOST.md)。
- Rust 模块细节：只在 [../core/README.md](../core/README.md)；规则在 [../core/AGENTS.md](../core/AGENTS.md)。
- 事实变化先改它的单一 home，再改其他页面的指针；发现重复表述与代码冲突时以代码为准并同步单一 home。

## 写作约束

- 示例只使用占位符：`example.com`、`remote.example.com`、`203.0.113.10`、`192.168.1.50`、`my-vps` 等；不写真实域名、IP、访问码、配对 token、设备 ID、凭据、私钥或作者本机环境。
- 一律客观现在时；升级/迁移属变更文档，可用变化语气并写清版本。
- 一句话一个物理行；超过 5 行的长段落拆成子弹列表。
- 禁止复杂 ASCII 流程图；目录层级树与最简文字链路可以用编号或 bullet 表达。
- 不用修饰词与隐喻，直接写精确的字段名、路由、状态码与行为。
- 不写易漂移的动态事实：版本以 `package.json` / Release 为准；测试数字只写在根 [AGENTS.md](../AGENTS.md) 的验证快照；第三方服务限制指向官方说明；不写精确时间估计，除非有自更新来源。
- 链接相对路径以所在文件目录为基准，不写死本机绝对路径；跨文档默认指向整个文档，需要定位才用锚点。
- 改标题前先查全部引用，同步更新指向该锚点的链接；`docs/README.md` 的编号标题与旧锚点也可能被外部引用，不轻易改名。
- 文件用 UTF-8 无 BOM、LF 换行；代码围栏用三反引号并标注语言，开闭成对。

## 改动后校验

- 运行 `node scripts/check-doc-links.mjs`，要求退出码 0，输出 `ALL LINKS/ANCHORS OK`。
- 运行 `git diff --check` 检查行尾空白/冲突标记；确认改动文件无 BOM、无 CRLF。
- 新增、重命名或删除文档时，同步根 [AGENTS.md](../AGENTS.md) 的文档地图；面向用户的文档另外同步 `docs/README.md` §7 的链接，再重跑校验。
- 用户操作的命令、字段或行为发生变化时，同一个改动内同步对应单一 home 与引用它的手册；做不到就记入根 AGENTS 待办，不静默留下矛盾。
