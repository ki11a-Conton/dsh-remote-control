# examples/ — 规则层

继承根规则，见 [../AGENTS.md](../AGENTS.md)；本目录模板清单、契约与日志说明见 [README.md](README.md)。

## 模板规则

- 保持内核监督契约：脚本接收 `-ParentPid <内核 PID>`、常驻并重连；由插件启动时只依赖该参数，其它参数仅手动使用。
- 端口注入优先：凡示例脚本读取插件监听端口，顺序为注入的 `DSH_REMOTE_EFFECTIVE_PORT` → `DSH_REMOTE_CONFIG_PATH`（或 `DSH_HOME`/用户目录下的 `remote-control/config.json`，该文件缺失时再试 home 根旧名）→ 默认 `18765`；Cloudflare 命名隧道由 `config.yml` 的 `service` 固定端口，不读取这两个端口变量。
- PowerShell 模板保留 `#requires -Version 7.0`；bash 模板保留 `#!/usr/bin/env bash`、LF 与可执行位。
- 只使用占位符：域名用 `example.com` 及其子域（如 `remote.example.com`、`dsh.example.com`），SSH 别名用 `my-vps`，IP 用 RFC 5737 示例地址（`203.0.113.0/24`、`198.51.100.0/24`、`192.0.2.0/24`）或 RFC 1918 私网地址。
- 不写真实域名、IP、VPS 地址、用户目录、证书路径、密钥、token、隧道凭据或真实访问码。
- 模板注释不新增长部署流程；完整步骤、验证、排障与安全提醒属于 [部署总览](../docs/README.md) 与 `docs/01`–`04`；现有模板头部已有简版一次性 Setup/Before using 提示，修改时只保留前提、设置入口与手册指针，不再扩写。
- 改默认端口、日志文件名或路径、环境变量或参数时，同步更新 [README.md](README.md)、对应入口手册（[docs/03](../docs/03-vps-ssh-nginx.md)、[docs/04](../docs/04-cloudflare-tunnel.md)）与 [架构说明](../docs/ARCHITECTURE.md) 的「隧道监督脚本契约」。
- 改插件配置字段或端口语义时另行同步 [配置参考](../docs/CONFIG.md)。
- `examples/logs/` 已被 `.gitignore` 忽略，不提交日志；复制出的真实配置、SSH 密钥与 Cloudflare 凭据也不进仓库。
- `start-cloudflare-tunnel.ps1` 的 `ConfigPath` 参数默认值为空串，实际默认值在脚本体内赋为 `%USERPROFILE%\.cloudflared\config.yml`，不在 `param()` 默认值里；不要写成参数默认值。
- Cloudflare 模板只支持 `config.yml` 命名隧道，不支持 Zero Trust 面板的 Token 隧道模式；若改此能力，先同步 [docs/04](../docs/04-cloudflare-tunnel.md)。
- 示例脚本会常驻并连接外部服务；改动必须由维护者按对应手册人工干跑验证，仓库的 Node 测试不覆盖模板运行行为。
