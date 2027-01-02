# examples/ — 隧道与反代模板

- 职责：提供可复制的 SSH 反向隧道监督器、Cloudflare 命名隧道监督器与 nginx TLS 反代配置模板。
- 模板规则见 [AGENTS.md](AGENTS.md)；根规则见 [../AGENTS.md](../AGENTS.md)。
- 设计契约：[架构说明 · 隧道监督脚本契约](../docs/ARCHITECTURE.md#隧道监督脚本契约)。
- 部署手册：[03 · 自建服务器（VPS + SSH + nginx）](../docs/03-vps-ssh-nginx.md)、[04 · Cloudflare Tunnel](../docs/04-cloudflare-tunnel.md)、[通用反向代理要求](../docs/README.md#43-通用反向代理要求所有公网入口)。

## 模板与手册分工

- 本目录说明只覆盖起始模板、默认值、环境变量、参数与脚本契约；模板头部的一次性设置提示不替代手册，复制、编辑、应用与排障以对应部署手册为准。
- 部署前把需要的文件复制到运行 DSH 的用户可写目录，再替换占位符；不要把仓库内路径直接当成长期部署路径。
- 修改默认端口、日志名、参数或环境变量时，同步对应手册与本目录说明书；修改监督或端口注入契约时同步 [架构说明](../docs/ARCHITECTURE.md)。
- 模板改动需要按对应手册人工干跑验证；仓库的 Node 测试不执行这些脚本，也不连接真实 VPS、Cloudflare 或域名。
- 真实域名、VPS 地址、证书路径、访问码、配对 token、SSH 私钥与 Cloudflare 凭据只放在部署者本机，不进入仓库、日志或文档。

## 共同契约摘要

- 插件只按 `-ParentPid <内核 PID>` 启动监督脚本，并注入 `DSH_REMOTE_EFFECTIVE_PORT` 与 `DSH_REMOTE_CONFIG_PATH`；插件不会传 `-ConfigPath` 等额外参数。
- Windows 由 `pwsh -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File <script> -ParentPid <pid>` 启动；Linux 直接执行带可执行位的脚本并传 `-ParentPid`。
- 监督脚本常驻、自行重连、观察父进程是否存活；内核退出时也负责回收子进程树（Windows `taskkill /T /F`，Unix 进程组信号）。
- 状态中的 `tunnel.active` 或 `tunnels[].active` 只表示监督脚本进程存活，不代表 SSH 或 cloudflared 已连通。
- SSH 模板解析本地插件端口的优先级：注入的 `DSH_REMOTE_EFFECTIVE_PORT` → `DSH_REMOTE_CONFIG_PATH` 或 `$DSH_HOME`/用户目录配置里的 `port` → `18765`；端口回退时以注入值为准。
- Cloudflare 命名隧道由 `config.yml` 的 `service` 指向插件实际监听端口；模板不读取端口注入变量，改端口时按 [04 · 日常维护](../docs/04-cloudflare-tunnel.md) 同步配置。
- 所有脚本把日志写到脚本同目录的 `logs/`；Linux 上该目录必须由运行 DSH 的普通用户可写，不要留下仅 root 可写的目录。
- `examples/logs/` 已被忽略，任何模板日志、`.out.log`、`.err.log` 都不提交。

## 模板清单

| 文件 | 平台 | 作用 | 对应手册 |
|---|---|---|---|
| `start-tunnel.ps1` | Windows | 自建 SSH 反向隧道监督模板（PowerShell 7） | [03 · 电脑端](../docs/03-vps-ssh-nginx.md) |
| `start-tunnel.sh` | Linux/macOS | 自建 SSH 反向隧道监督模板（bash） | [03 · 电脑端](../docs/03-vps-ssh-nginx.md) |
| `start-cloudflare-tunnel.ps1` | Windows | Cloudflare 命名隧道监督模板（PowerShell 7） | [04 · 把隧道交给插件托管](../docs/04-cloudflare-tunnel.md) |
| `start-cloudflare-tunnel.sh` | Linux/macOS | Cloudflare 命名隧道监督模板（bash） | [04 · 把隧道交给插件托管](../docs/04-cloudflare-tunnel.md) |
| `nginx-dsh-remote.conf` | Linux VPS | nginx TLS 终止与反代模板 | [03 · nginx 配置](../docs/03-vps-ssh-nginx.md)、[通用反向代理要求](../docs/README.md#43-通用反向代理要求所有公网入口) |

## start-tunnel.ps1

- 职责：持续维护 `ssh -N -T -R 127.0.0.1:<RemotePort>:<LocalHost>:<插件端口>`，把服务器回环端口转发到本机插件监听端口，失败自动重连。
- 平台与前置：Windows；要求 PowerShell 7、OpenSSH `ssh.exe`、`~/.ssh/config` 或 `user@host` 的免密登录目标；脚本不负责安装或配置 SSH。
- 脚本顶部设置：`$SshTarget = 'my-vps'`、`$RemotePort = 18766`、`$LocalHost = '127.0.0.1'`、`$SshOptions`（`BatchMode=yes`、`ExitOnForwardFailure=yes` 等）与 `$ReconnectDelaySeconds = 5`；这些值在 `param()` 之后的 settings 段。
- 端口解析：先读合法的 `DSH_REMOTE_EFFECTIVE_PORT`；否则读 `DSH_REMOTE_CONFIG_PATH` 指向的配置，缺省为 `$DSH_HOME\remote-control\config.json` 或 `%USERPROFILE%\.dsh\remote-control\config.json`，该文件缺失时再试 home 根的旧 `remote-control-config.json`；再取 `config.port` 或顶层 `port`；都没有时用 `18765`。
- 生命周期：监控 `-ParentPid`，父进程退出即停止；每 5 秒检查插件端口变化并重连；SSH 退出或启动异常后等待 `$ReconnectDelaySeconds` 再试。
- 单实例：用 Windows 命名 mutex `Local\DshRemoteControlTunnel` 阻止同一会话重复启动监督器。
- 日志：`logs/tunnel.log` 记录监督事件；每次尝试写 `logs/ssh-<时间戳>.out.log` 与 `logs/ssh-<时间戳>.err.log`；脚本自动创建 `logs/`。
- 对应手册：[03 · 电脑端](../docs/03-vps-ssh-nginx.md)；修改默认值或端口优先级时同步该手册与架构契约。

## start-tunnel.sh

- 职责：与 `start-tunnel.ps1` 相同的 SSH 反向隧道监督，面向 Linux/macOS 的 bash 环境。
- 平台与前置：Linux/macOS；要求 bash、`ssh` 与可用的 SSH 别名免密登录；读取配置文件端口时需要 `node`，没有 `node` 时若没有注入端口则回退 `18765`。
- 环境变量默认值：`DSH_TUNNEL_SSH_TARGET=my-vps`、`DSH_TUNNEL_REMOTE_PORT=18766`、`DSH_TUNNEL_LOCAL_HOST=127.0.0.1`、`DSH_TUNNEL_RECONNECT_DELAY=5`、`DSH_TUNNEL_SSH_BIN=ssh`。
- 端口解析：先读 `DSH_REMOTE_EFFECTIVE_PORT`；否则读 `DSH_REMOTE_CONFIG_PATH` 或 `${DSH_HOME:-$HOME/.dsh}/remote-control/config.json`，该文件缺失时再试 home 根的旧 `remote-control-config.json`；有 `config` 对象时只取它的 `port`，否则取顶层 `port`；最后回退 `18765`。
- 生命周期：解析 `-ParentPid`/`--ParentPid`；父进程退出即终止 SSH；每 5 秒检查端口变化；SSH 退出后按 `DSH_TUNNEL_RECONNECT_DELAY` 重连；无 Windows mutex。
- 日志：`logs/tunnel-linux.log` 记录监督事件；每次尝试写 `logs/ssh-<时间戳>.out.log` 与 `logs/ssh-<时间戳>.err.log`；目录必须对运行 DSH 的用户可写。
- 对应手册：[03 · 电脑端](../docs/03-vps-ssh-nginx.md)。

## start-cloudflare-tunnel.ps1

- 职责：持续运行 `cloudflared tunnel --no-autoupdate --config "<ConfigPath>" run`，用命名隧道把稳定 HTTPS 主机名指向本机插件端口，失败后重启连接器。
- 平台与前置：Windows；要求 PowerShell 7、可执行的 `cloudflared.exe`、有效的命名隧道 `config.yml` 与凭据文件、已在 Cloudflare 配置 DNS 路由。
- 参数：`-ParentPid`、`-ConfigPath`、`-Cloudflared`、`-ReconnectDelaySeconds`（默认 `5`）；插件只传 `-ParentPid`，其余参数仅手动启动时有效。
- 默认值位置：`ConfigPath` 在 `param()` 中只声明空串，实际默认值 `%USERPROFILE%\.cloudflared\config.yml` 在脚本体内（settings 段）赋值；`Cloudflared` 为空时在脚本体内按 PATH、`%ProgramFiles%\cloudflared`、`%ProgramFiles(x86)%\cloudflared` 查找。
- 生命周期：每 2 秒检查 `-ParentPid`，父进程退出或异常时用 `taskkill /T /F` 回收 cloudflared 进程树；退出后按重连间隔重试。
- 单实例：使用 Windows 命名 mutex `Local\DshCfRelayTunnel`。
- 日志：`logs/cf-tunnel.log` 记录监督事件；每次尝试写 `logs/cf-run-<时间戳>.out.log` 与 `.err.log`；每次启动 cloudflared 前清理旧 `cf-run-*.log`，保留最近 16 个文件（out/err 合并计数）。
- 限制：只支持 `config.yml` 命名隧道，不支持 Zero Trust 面板 Token 模式；`config.yml` 的 `service` 需指向插件实际端口。
- 对应手册：[04 · Cloudflare Tunnel](../docs/04-cloudflare-tunnel.md)。

## start-cloudflare-tunnel.sh

- 职责：与 `start-cloudflare-tunnel.ps1` 对应的 Linux/macOS 云隧道监督器，运行同一 `cloudflared tunnel --no-autoupdate --config "<config>" run` 命令。
- 平台与前置：Linux/macOS；要求 bash、可用的 `cloudflared`、命名隧道 `config.yml` 与凭据文件；启动前检查可执行文件与配置文件存在。
- 环境变量默认值：`DSH_CF_CLOUDFLARED=cloudflared`、`DSH_CF_CONFIG=$HOME/.cloudflared/config.yml`、`DSH_CF_RECONNECT_DELAY=5`；脚本无 `-ConfigPath` 参数，用这些环境变量或修改脚本默认值。
- 生命周期：解析 `-ParentPid`/`--ParentPid`；每 2 秒检查父进程并在退出时停止 cloudflared；cloudflared 退出后按重连间隔重试；无 Windows mutex。
- 日志：`logs/cf-tunnel-linux.log` 记录监督事件；每次尝试写 `logs/cf-run-<时间戳>.out.log` 与 `.err.log`；不会自动清理旧 `cf-run-*.log`，长期运行需自行轮转。
- 限制：只支持 `config.yml` 命名隧道，不支持 Token 面板模式；目录 `logs/` 必须对运行 DSH 的用户可写。
- 对应手册：[04 · Cloudflare Tunnel](../docs/04-cloudflare-tunnel.md)。

## nginx-dsh-remote.conf

- 职责：VPS 上的 nginx TLS 终止与反向代理示例，把 HTTPS 请求经 SSH 反向隧道的 `127.0.0.1:18766` 转发到电脑上的插件监听端口。
- 前置与占位符：Linux VPS 上的 nginx 与证书；把 `remote.example.com` 替换为实际域名，把 `/etc/letsencrypt/live/remote.example.com/` 下的证书路径替换为实际路径。
- TLS 与跳转：监听 80/443（`ssl http2`），80 保留 `/.well-known/acme-challenge/` 给 ACME 并将其它请求 301 到 HTTPS；引用 `options-ssl-nginx.conf` 与 `ssl-dhparams.pem`，缺失时按 [03 手册](../docs/03-vps-ssh-nginx.md) 替换。
- WebSocket 与上下文：`map $http_upgrade $dsh_connection_upgrade` 必须位于 `http {}` 上下文；可从 `conf.d/` 或 `sites-enabled/` 引入，但要处于 `http {}` 内。
- 反代头与长连接：设置 `Host`、`X-Real-IP`、`X-Forwarded-For`、`X-Forwarded-Proto`，转发 `Upgrade`/`Connection`，`proxy_http_version 1.1`，`proxy_read_timeout 3600s`、`proxy_send_timeout 3600s`。
- 缓冲与请求体：关闭 `proxy_buffering` 与 `proxy_request_buffering` 以支持 SSE/流式响应；`client_max_body_size 64m` 是保守值，内核请求体上限为 `128 MiB`，需要更大上传时同时调整两处。
- 端口与日志：`proxy_pass http://127.0.0.1:18766` 必须与 `start-tunnel` 的 `RemotePort` 一致；模板不定义 `access_log`/`error_log`，沿用 nginx 全局日志配置。
- 对应手册：[03 · nginx 配置](../docs/03-vps-ssh-nginx.md) 与 [通用反向代理要求](../docs/README.md#43-通用反向代理要求所有公网入口)。

## 改动影响路由

- 修改 `-ParentPid`、端口注入或监督器生命周期：同步 [架构说明 · 隧道监督脚本契约](../docs/ARCHITECTURE.md#隧道监督脚本契约)、[03](../docs/03-vps-ssh-nginx.md)、[04](../docs/04-cloudflare-tunnel.md) 与相关模板说明。
- 修改默认端口、日志名或路径、参数、环境变量：同步对应部署手册与本 README；涉及插件字段时同步 [配置参考](../docs/CONFIG.md)。
- 修改 nginx 指令或上传限制：同步 [03](../docs/03-vps-ssh-nginx.md) 与 [通用反向代理要求](../docs/README.md#43-通用反向代理要求所有公网入口)。
- 修改模板后按对应手册人工干跑验证，不提交 `examples/logs/`、真实配置或任何真实凭据。
