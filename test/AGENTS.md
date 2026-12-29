# test/ — 规则层

继承根规则，见 [../AGENTS.md](../AGENTS.md)；测试运行方式与覆盖映射见 [README.md](README.md)。

## 编写与维护规则

- 新增、重命名或删除测试文件时，同步 `package.json` 的 `test` 显式清单、[README.md](README.md) 的覆盖映射与根 [../AGENTS.md](../AGENTS.md) 的测试快照。
- 绝不读写真实 DSH profile、`~/.dsh`、用户配置或凭据；需要 home 时用 `fs.mkdtempSync` 创建临时目录，通过临时 `DSH_HOME` 或 `DSH_REMOTE_CORE` 指向隔离对象。
- 每个使用临时目录或修改环境变量的用例必须在 `finally` 中恢复环境、关闭服务与插件、杀掉子进程树并删除临时目录。
- 临时目录只允许放在 `os.tmpdir()` 或插件根的 `.test-tmp-*`；不要写到用户主目录、仓库受跟踪路径或固定共享目录。
- 网络只允许 loopback mock；HTTP/WS 服务与隧道 mock 绑定 `127.0.0.1` 的临时端口（`port: 0`），不访问真实 DSH、云服务、外网或 live 端口。
- 测试与断言框架只用 Node 内置 `node:test` 与 `node:assert/strict`；不新增 devDependency，也不引入浏览器测试框架。
- VM 跨 realm 深比较是现有遗留例外：`browser-compat.test.mjs` 从 `node:assert` 引入 `deepEqual as looseDeepEqual`；新增断言不得仿用，先转为同 realm 值或用严格断言比较。
- 需要真实内核的测试在找不到 `bin/` 候选时用 `t.skip` 跳过，并提示先运行构建脚本；测试自身不得偷偷构建内核。
- 共享夹具优先复用已有 harness；拆分大测试时先抽出非 `*.test.mjs` 的 helper，再同步 `package.json` 的显式清单与文档映射。
- 文件头注释必须与实现一致；改动用例范围或测试机制时同步更新文件头说明。
- 测试不得碰 live 插件或 live 端口，也不得依赖运行中 DSH 宿主、真实配对二维码或真实设备。
- 不提交测试日志、临时配置、生成的状态文件或 `.test-tmp-*`。

## 改动后检查

- 新增或改动用例后运行 `npm test`；只在本次相关文件上快速迭代时可运行 `node --test test/<file>.test.mjs`，提交前仍以完整清单为准。
- 改 `core/` 后先重建本机内核，再运行 `npm run test:rust` 与 `npm test`；需要验证真实内核配置 API 时设置 `DSH_RC_REAL_CORE` 再跑 `npm test`。
- 改测试文档后运行 `node scripts/check-doc-links.mjs`，并确认相关 Markdown 为 UTF-8 无 BOM、LF。
