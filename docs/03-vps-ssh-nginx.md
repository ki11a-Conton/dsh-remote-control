# 03 · 自建服务器（VPS + SSH 反向隧道 + nginx）部署手册

> 面板名称：**公网入口 · 自建服务器**（自定义域名想显示此标签可在 `publicLabels` 配；`*.sslip.io` 自动显示）
> 难度：★★★★ ｜ 成本：一台有公网 IP 的 VPS + 一个域名（可省）｜ 耗时：30–60 分钟
> 适合想自己掌控全部链路、已有云服务器和域名的人。**没有 VPS 就直接看 [Tailscale Funnel](02-tailscale-funnel.md)，不用为此专门买服务器。**

## 1. 架构与前提

- 另一台设备浏览器 → HTTPS（443）→ `https://remote.example.com`（你的域名，A 记录指向 VPS）。
- → VPS（nginx + Let's Encrypt，TLS 终止）→ `proxy_pass http://127.0.0.1:18766`。
- → sshd ← SSH 反向隧道（电脑主动建立：`ssh -N -T -R 127.0.0.1:18766:127.0.0.1:18765 my-vps`）。
- → 电脑 `127.0.0.1:18765`（插件 Rust 内核）→ 本机 DSH 网页端。

- 另一台设备只访问你的 HTTPS 域名，不需要 VPN 或 App；VPS 只做 TLS 终止与转发，DSH 和插件仍跑在电脑上。
- **VPS 的 18766 只绑定回环，不能对公网开放**；公网只开 22（SSH，建议限来源/仅密钥）、80、443。
- 电脑必须开机、DSH 与 SSH 隧道必须在线，三缺一另一台设备就打不开。
- 示例里的 `remote.example.com`、`my-vps`、`18766`、`203.0.113.10` 都是占位符。

**准备清单：**

- [ ] 一台 Linux VPS（任意云厂商，有 root 或 sudo）；一个域名（或下面的 sslip.io 备选），能改 A 记录
- [ ] 电脑与 VPS 的 SSH 密钥登录可用（推荐 ed25519）；VPS 安全组允许入站 **22 / 80 / 443**，**不要开放 18766**
- [ ] 电脑已按[总览 · 安装插件](README.md#2-所有入口共用安装插件)装好最新版插件；Windows 电脑另有 **PowerShell 7**（`pwsh.exe`），Linux 用 bash
- [ ] 建议先完成 [01 · 局域网](01-lan-wifi.md)，出问题时可先在家里确认另一台设备和插件本身是好的

> **没有域名？** 用 `203-0-113-10.sslip.io`（把 VPS 公网 IPv4 的点换成横线）作为主机名：sslip.io 按主机名里的 IP 自动解析，不需要加 A 记录；`dig +short 203-0-113-10.sslip.io` 返回 VPS IP 即可。证书、`server_name`、`proxy_pass` 里的域名都换成它。sslip.io 不归你所有，第三方 DNS 可用性或限流可能影响访问，长期使用建议自己的域名。

## 2. 服务器端（VPS）

以下以 Debian/Ubuntu 为例（root 或加 `sudo`）。**动手前先盘点现状**（`sudo nginx -T`、`sudo certbot certificates`、现有站点与安全组）：

> **若 VPS 已有 nginx 站点/证书服务其它业务，不要覆盖或删除**：只新增独立站点文件，`server_name` 用独立子域名；同名文件已存在时备份或换唯一文件名。

### 2.1 DNS 指向 VPS

在域名注册商/DNS 处添加 A 记录：主机记录 `remote`（即 `remote.example.com`）→ 记录值 `203.0.113.10`（你的 VPS 公网 IPv4）。服务器有可用 IPv6 再加 AAAA，否则不要加（部分设备会优先走 IPv6 而超时）。验证 `dig +short remote.example.com` 返回 VPS IP；生效前不要急着签证书（Let's Encrypt 校验会失败）。

### 2.2 安装 nginx / certbot

```bash
ssh root@203.0.113.10    # 换成你的实际用户@VPS 地址/别名
sudo apt update && sudo apt install -y nginx certbot python3-certbot-nginx
sudo systemctl enable --now nginx && sudo mkdir -p /var/www/certbot
```

### 2.3 先用 HTTP 配置签下证书

临时配置使用独立文件名 `/etc/nginx/sites-available/dsh-remote-acme.conf`（若已存在，换更独特的名字并同步改软链；若已有站点占 80 且 `server_name` 相同，先和用户确认/停用冲突站点）：

```bash
sudo tee /etc/nginx/sites-available/dsh-remote-acme.conf >/dev/null <<'EOF'
server {
    listen 80;
    listen [::]:80;
    server_name remote.example.com;
    location /.well-known/acme-challenge/ { root /var/www/certbot; }
    location / { return 404; }
}
EOF
sudo ln -sf /etc/nginx/sites-available/dsh-remote-acme.conf /etc/nginx/sites-enabled/dsh-remote-acme.conf
sudo nginx -t && sudo systemctl reload nginx
```

申请证书（写入 `/etc/letsencrypt/live/remote.example.com/`）：

```bash
sudo certbot certonly --webroot -w /var/www/certbot \
  -d remote.example.com --agree-tos -m you@example.com --no-eff-email
sudo ls -l /etc/letsencrypt/live/remote.example.com/   # 确认证书存在
sudo rm /etc/nginx/sites-enabled/dsh-remote-acme.conf /etc/nginx/sites-available/dsh-remote-acme.conf
```

> 提示无法验证域名：确认 DNS 已生效、VPS 安全组/防火墙放行 80、没有别的服务占用 80；查看 `/var/log/letsencrypt/letsencrypt.log`。

### 2.4 换成正式 nginx 配置

用仓库示例 [examples/nginx-dsh-remote.conf](../examples/nginx-dsh-remote.conf) 作模板（已处理 WebSocket Upgrade、SSE 不缓冲、长连接超时）。先把模板传到 VPS（在电脑终端执行，`my-vps` 是你的 SSH 别名）：

```bash
scp /path/to/dsh-remote-control/examples/nginx-dsh-remote.conf my-vps:/tmp/nginx-dsh-remote.conf
# Windows PowerShell（先 cd 到仓库根目录，避免 C: 被误认为远程主机）：
# scp .\examples\nginx-dsh-remote.conf my-vps:/tmp/nginx-dsh-remote.conf
```

在 VPS 上安装并编辑：

```bash
# 目标文件若已存在，先备份或换一个唯一文件名（如 dsh-remote-<子域名>.conf，并同步改命令）
sudo ls -l /etc/nginx/sites-available/dsh-remote.conf 2>/dev/null || true
if [ -e /etc/nginx/sites-available/dsh-remote.conf ]; then
  sudo cp -a /etc/nginx/sites-available/dsh-remote.conf /etc/nginx/sites-available/dsh-remote.conf.bak-$(date +%F-%H%M%S)
fi
sudo cp /tmp/nginx-dsh-remote.conf /etc/nginx/sites-available/dsh-remote.conf
sudo nano /etc/nginx/sites-available/dsh-remote.conf
```

（不想用 scp 也可直接在 VPS 上 `sudo nano` 粘贴仓库配置再替换域名。）`sites-enabled/dsh-remote.conf` 软链若已被其它站点占用，换唯一站点文件名即可。

需要改的地方：

- 所有 `remote.example.com` → 你的域名（`server_name` 两处、证书路径两处）；`proxy_pass http://127.0.0.1:18766;` 若改过隧道远端端口一起改；`client_max_body_size` 按需调整（插件请求体上限见 [CONFIG → 配置说明](CONFIG.md#配置说明) 的契约常量）。
- 若 `nginx -t` 报找不到 **`options-ssl-nginx.conf` 或 `ssl-dhparams.pem`**：把包含它们的两行删除，换成 `ssl_protocols TLSv1.2 TLSv1.3;`（这些文件通常由 `python3-certbot-nginx` 提供）。

启用站点（Debian/Ubuntu 默认只加载 `sites-enabled/*`；若同名软链已被其它站点占用，先核对或换唯一站点文件名并同步改命令）：

```bash
sudo ln -sf /etc/nginx/sites-available/dsh-remote.conf /etc/nginx/sites-enabled/dsh-remote.conf
```

检查并重载，确认监听 80/443：

```bash
sudo nginx -t && sudo systemctl reload nginx
sudo ss -lntp | grep -E ':80|:443'
```

### 2.5 防火墙、安全组与证书续期

- 云安全组只放行 **22**（或你的 SSH 端口）、**80**、**443**；**不要**放行 18766。本机若用 ufw：`sudo ufw allow OpenSSH && sudo ufw allow 'Nginx Full' && sudo ufw status`。VPS 不需要也不应运行 DSH。
- Let's Encrypt 证书有效期由服务商规定；certbot 通常自带 systemd timer：`systemctl list-timers | grep -i certbot || true`、`sudo certbot renew --dry-run` 验证；没有自动续期就加 cron 或 systemd timer 定期 `certbot renew --quiet` 并 reload nginx。

## 3. 电脑端（建立 SSH 反向隧道）

### 3.1 配置 SSH 密钥登录

**Windows（PowerShell）**：

```powershell
# 还没有密钥就生成一把（建议不设口令；设了口令需要 ssh-agent）
ssh-keygen -t ed25519 -f "$env:USERPROFILE\.ssh\id_ed25519" -C "dsh-remote"
# 把公钥装到服务器（这一步会要求输入一次 VPS 登录密码；也可让云控制台添加）
Get-Content "$env:USERPROFILE\.ssh\id_ed25519.pub" | ssh root@203.0.113.10 "mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
```

**Linux / macOS**：`ssh-keygen -t ed25519 -C "dsh-remote"`（已有 `~/.ssh/id_ed25519` 可跳过）；`ssh-copy-id root@203.0.113.10`（或手动追加公钥到服务器 `~/.ssh/authorized_keys`）。

编辑 `~/.ssh/config`（Windows：`notepad $env:USERPROFILE\.ssh\config`）：

```sshconfig
Host my-vps
    HostName 203.0.113.10
    User root
    IdentityFile ~/.ssh/id_ed25519
    ServerAliveInterval 30
    ServerAliveCountMax 3
```

Linux 上确保权限：`chmod 700 ~/.ssh && chmod 600 ~/.ssh/config ~/.ssh/id_ed25519`。验证**免密登录**：

```bash
ssh my-vps "echo ok"          # 应输出 ok，不询问密码
ssh -N -T my-vps              # 应静默挂起、不报错；按 Ctrl+C 结束
```

> 仍要求密码/口令：检查公钥是否写入服务器 `~/.ssh/authorized_keys`、私钥路径/权限、是否设了 passphrase（可以 `ssh-add` 或重新生成无口令密钥）。脚本用 `BatchMode=yes`，**不会**弹出密码提示，必须做到免密。

### 3.2 复制并修改隧道监督脚本

插件启动时拉起这个脚本，只传 `-ParentPid <内核 PID>` 并注入 `DSH_REMOTE_EFFECTIVE_PORT` / `DSH_REMOTE_CONFIG_PATH`；契约见 [ARCHITECTURE · 隧道监督脚本契约](ARCHITECTURE.md#隧道监督脚本契约)。
示例脚本优先读环境变量（旧轮询 `config.port` 仅 fallback），保持 SSH 隧道、断线自动重连，并在 DSH/插件退出时一起退出；不需要手动常驻运行。
**旧复制脚本若只轮询 `config.port`，遇到端口回退会连错端口：请更新脚本或固定空闲端口（见 [UPGRADING.md](UPGRADING.md)）。**
脚本清单与模板说明见 [examples/README.md](../examples/README.md)。

**Windows**：

```powershell
New-Item -ItemType Directory -Force C:\dsh-remote | Out-Null
Copy-Item "C:\src\dsh-remote-control\examples\start-tunnel.ps1" C:\dsh-remote\start-tunnel.ps1
notepad C:\dsh-remote\start-tunnel.ps1
```

把文件顶部设置改成你的：`$SshTarget = 'my-vps'`（与 `~/.ssh/config` 的 Host 一致，或 `user@host`）、`$RemotePort = 18766`（与 nginx `proxy_pass` 一致）、`$LocalHost = '127.0.0.1'`（一般不改）。
保存后用 `(Get-Command pwsh).Source` 确认 PowerShell 路径（常见 `C:\Program Files\PowerShell\7\pwsh.exe`）。
脚本要求 PowerShell 7.x（`#requires -Version 7.0`），**不要用 Windows 自带的 powershell.exe 5.1**；日志写到同目录 `logs\tunnel.log` 与 `logs\ssh-*.out.log` / `ssh-*.err.log`（即 `C:\dsh-remote\logs\`）。

**Linux**：

```bash
sudo mkdir -p /opt/dsh-remote
sudo cp ~/dsh-remote-control/examples/start-tunnel.sh /opt/dsh-remote/start-tunnel.sh
sudo chmod +x /opt/dsh-remote/start-tunnel.sh
# 重要：脚本由「运行 DSH 的普通用户」启动（不是 root），必须能创建并写入自己的 logs/；
# 把目录交给运行 DSH 的用户（$USER 是当前登录用户；DSH 以别的用户运行则换成那个用户）：
sudo chown -R "$USER:$USER" /opt/dsh-remote
mkdir -p /opt/dsh-remote/logs && touch /opt/dsh-remote/logs/.write-test && rm /opt/dsh-remote/logs/.write-test && echo "logs writable"
nano /opt/dsh-remote/start-tunnel.sh
```

不用 `/opt` 时可放到运行 DSH 的用户自己的目录（如 `~/.local/share/dsh-remote/`），并把 `tunnelScript` 改成对应绝对路径；关键是**该用户对脚本目录及 `logs/` 可写**。
改文件开头的 `SSH_TARGET="${DSH_TUNNEL_SSH_TARGET:-my-vps}"` 与 `REMOTE_PORT="${DSH_TUNNEL_REMOTE_PORT:-18766}"`（也可用环境变量覆盖）。
日志位于脚本旁 `logs/tunnel-linux.log`、`logs/ssh-*.out.log`、`logs/ssh-*.err.log`；**`logs/` 不存在或为空时先查权限/属主**。
脚本必需 `bash`，`node` 可选：仅在 `DSH_REMOTE_EFFECTIVE_PORT` 缺失（旧内核未注入）时用于从配置读取 `port` 回退，新内核注入后不调用；`node` 不可用或读取失败时回退 18765。

### 3.3 修改插件配置

按[总览 · 修改配置的标准流程](README.md#41-修改配置的标准流程)操作：本渠道要填的字段如下（**片段，不是整份文件**）；`tunnelScript`/`tunnels` 等手改后请在面板点「应用更改」（触发内核重启约 1 秒），`publicBaseUrls` 可在面板高级区填写即时生效；升级/回退见 [UPGRADING.md](UPGRADING.md)：

Windows `%USERPROFILE%\.dsh\remote-control\config.json`（设了 `DSH_HOME` 时用 `$DSH_HOME\remote-control\config.json`）：

```json
{
  "config": {
    "publicBaseUrls": ["https://remote.example.com"],
    "publicLabels": { "remote.example.com": "自建服务器" },
    "tunnelScript": "C:\\dsh-remote\\start-tunnel.ps1",
    "tunnelPwsh": "C:\\Program Files\\PowerShell\\7\\pwsh.exe"
  }
}
```

Linux `~/.dsh/remote-control/config.json`（设了 `DSH_HOME` 时用 `$DSH_HOME/remote-control/config.json`）：

```json
{
  "config": {
    "publicBaseUrls": ["https://remote.example.com"],
    "publicLabels": { "remote.example.com": "自建服务器" },
    "tunnelScript": "/opt/dsh-remote/start-tunnel.sh",
    "tunnelPwsh": ""
  }
}
```

本渠道注意点（字段含义见 [CONFIG → 配置说明](CONFIG.md#配置说明)）：

- `publicBaseUrls` 已有其它入口就保留并追加这个域名。
- **已有主隧道在用 `tunnelScript`**（例如同时配了别的渠道）：把本 VPS 隧道放进 `tunnels` 数组（`{name, script, pwsh}`），不要覆盖主隧道；只配这一个时直接用 `tunnelScript`。
- 不要混淆：`port` 是电脑本机插件请求端口（默认 18765；被占用回退不改写它，实际监听看面板 `effectivePort`）；`$RemotePort` / nginx 的 18766 是 VPS 端隧道入口端口。

### 3.4 启动并确认隧道被插件拉起

应用或重启 DSH（手改点「应用更改」；restart 类自动重启内核约 1 秒，不重启 DSH；controller/旧 relay 或旧内核不可用时只读降级并提示更新插件/重启 DSH，仓库内不会自动重启 DSH），等 10–15 秒，依次检查：

1. **面板**：设置 → 远程控制出现 **公网入口 · 自建服务器**（示例配置用 `publicLabels` 指定该名称；未配时自定义域名按默认规则显示「公网入口 · <主机名>」，二维码仍可用）；已配对的局域网入口仍在。
2. **插件状态接口**：`running: true`、`addresses` 含 `https://remote.example.com`；若用了插件管理的隧道，看 `tunnel.active` / `tunnels[]` 对应项（含义见[总览 · active 的权威含义](README.md#24-安装后的自检)）。
3. **VPS 上**：`sudo ss -lntp | grep 18766` 应看到 `sshd` 监听 `127.0.0.1:18766`（不是 `0.0.0.0`）。
4. **公网验证**：`curl -I https://remote.example.com/` 应返回 `HTTP/2 200`（或 200）并显示配对页/跳转；502 见排查表。
5. **WebSocket / 实时性**：另一台设备的浏览器扫码进入 DSH 后打开会话发一条消息，确认能流式更新；页面能加载但消息不更新时检查 nginx 是否用了示例里的 Upgrade 配置。

> **`tunnel.active: true` 只代表监督脚本进程存活，不代表 SSH 已连通**：必须同时看电脑端日志有 `connecting:`/SSH 连接记录，且 VPS 上 `127.0.0.1:18766` 真的在监听。Linux 上 `/opt/dsh-remote` 归 root、DSH 用户写不了 `logs/` 时，可能出现 `active: true` 但日志为空、公网 502。

## 4. 配对与使用

按[总览 · 配对规则](README.md#3-所有入口共用二维码链接与配对规则)操作。本渠道要点：在面板找到对应公网入口（示例配置写了 `publicLabels`，显示为「公网入口 · 自建服务器」；未配置时显示「公网入口 · <主机名>」），点刷新后用系统相机扫码（直接打开根网址会提示需一次性配对链接或二维码，属正常）；配对成功后把 `https://remote.example.com/` 加入书签；每个入口 Cookie 独立，局域网/这个域名/其它入口各自扫码；验收时另一台设备关闭 Wi-Fi 用蜂窝数据，确认走的是公网链路。

## 5. 日常维护

- **电脑端必须运行**：DSH + 插件 + 插件拉起的 SSH 脚本。DSH 退出时脚本和 ssh 子进程会被回收（设计行为），重开 DSH 自动重连；电脑睡眠/断网后脚本数秒自动重连，唤醒后通常自动恢复，否则重启 DSH 或看日志。
- **VPS 重启**：nginx 需开机自启（`systemctl enable nginx`）；电脑端会自动重连，VPS 恢复后几秒到几十秒恢复。
- **端口变化**：端口回退不改写 `config.port`，实际监听看面板 `effectivePort`；新示例脚本优先读 `DSH_REMOTE_EFFECTIVE_PORT`/`DSH_REMOTE_CONFIG_PATH` 并自动重连，旧脚本只轮询 `config.port` 会连错（更新脚本或固定空闲端口）；nginx 不用改（它连 18766），改了脚本的 `$RemotePort` 则同步改 nginx `proxy_pass` 并重启 nginx 与 DSH。
- **DSH/插件更新**：重启 DSH，确认新内核重新拉起隧道；看 `tunnel.active`，**并**看 `logs/` 有新连接日志、VPS `18766` 恢复监听。更新前备份配置和自定义脚本。
- **证书续期**：`certbot renew --dry-run` 验证；证书过期会导致另一台设备的浏览器 HTTPS 打不开。
- **关闭入口**：面板移除设备（可选）；关闭 DSH 即停止隧道；VPS 端只停用**本次创建的**站点软链（`sudo rm /etc/nginx/sites-enabled/<站点名> && sudo systemctl reload nginx`），需要时再恢复。**只有确认该 VPS 没有其它站点/服务在用 80/443、也没有其它证书/DNS 依赖时**，才关闭安全组 80/443、删除证书或 DNS 记录；先看 `sudo nginx -T`、`sudo certbot certificates`。
- **日志**：Windows 电脑 `C:\dsh-remote\logs\tunnel.log`、`ssh-*.out.log`、`ssh-*.err.log`；Linux 电脑 `/opt/dsh-remote/logs/tunnel-linux.log`、`ssh-*.out.log`、`ssh-*.err.log`；VPS `sudo tail -f /var/log/nginx/access.log /var/log/nginx/error.log`；插件状态/日志看面板、`remote-control/url.txt`、DSH 进程输出。

## 6. 故障速查（只列本渠道特有）

> 排查时把链路拆成三段：**另一台设备的浏览器 → nginx（公网 HTTPS）**、**nginx → 18766（SSH 隧道）**、**SSH → 电脑 18765（插件/DSH）**。每段分别用 `curl`、`ss`、日志验证，不要同时改多处。

| 分组 / 现象 | 可能原因 | 怎么查 / 怎么修 |
|---|---|---|
| **DNS/证书** `certbot` 验证失败 | DNS 未生效；80 被安全组拦；webroot 路径不对 | `dig +short` 确认解析；安全组放行 80；`/var/www/certbot` 存在且临时配置 ACME location 正确；看 `/var/log/letsencrypt/letsencrypt.log` |
| **DNS/证书** `nginx: [emerg] cannot load certificate` | 证书路径/域名不对，或没签发成功 | 检查 `/etc/letsencrypt/live/<你的域名>/fullchain.pem` 存在；域名、路径一致；看 certbot 日志 |
| **DNS/证书** 证书过期 | 自动续期未生效 | `sudo certbot renew --dry-run`；检查 timer/cron 并 reload nginx |
| **nginx** `unknown "dsh_connection_upgrade" variable` | 示例里的 `map` 没被加载 | 确认配置在 `/etc/nginx/sites-enabled/`（http 上下文）或把 map 移入 `http {}`；`sudo nginx -t` |
| **nginx** `nginx -t` 报缺 `options-ssl-nginx.conf` / `ssl-dhparams.pem` | certbot 没生成这两个文件 | 删掉示例里对应两行，换成 `ssl_protocols TLSv1.2 TLSv1.3;`（或装 `python3-certbot-nginx`）后重跑 `nginx -t` |
| **nginx** 打开是 404 / 默认站点 | `server_name` 不对，或请求到了别的站点 | 检查 `server_name`、DNS、`sudo nginx -T \| grep server_name`；不要覆盖已有站点；重启 nginx |
| **nginx** 页面能开但消息不实时 / WebSocket 断开 | 缺 Upgrade/Connection 头、开了 buffering、超时太短 | 用示例的 `proxy_http_version 1.1`、Upgrade/Connection、`proxy_buffering off`、`proxy_read_timeout 3600s`；改完 reload |
| **SSH/隧道** 公网 502 Bad Gateway | SSH 隧道没建立 / DSH 没运行 / 端口不对 / 内核正在自动重建 | 内核意外退出时 relay 自动重建内核，新内核重新拉起隧道监督进程，先重试一次页面；仍未恢复再查 VPS：`ss -lntp \| grep 18766`、`tail -n 50 /var/log/nginx/error.log`；电脑：看 `tunnel.log`，`ssh my-vps "echo ok"` 测免密，确认 `http://127.0.0.1:<插件端口>/` 有响应、DSH 在运行 |
| **SSH/隧道** 502 且日志 `connect() failed (111: Connection refused)` | VPS 18766 没有监听（隧道断了；常见于电脑侧内核退出后的重建间隙） | 在电脑上轮询 `GET http://127.0.0.1:<DSH 端口>/__remote_control__/status`，等 `coreSupervisor.recovering` 变为 `false`（公网入口只转发到内核端口，看不到该字段）；若 `coreSupervisor.exhausted` 为 `true`，按人工恢复处理（`POST /config/apply` 或重启 DSH）；看电脑端 `tunnel.log` 的 SSH 错误；手动 `ssh -N -T my-vps` 看报错 |
| **SSH/隧道** 502 且 `remote port forwarding failed for listen port 18766` | VPS 上旧 SSH 会话仍占着 18766，或端口被别的程序占用 | VPS：`sudo ss -lntp \| grep 18766`，结束陈旧 ssh 会话（`ps aux \| grep sshd`）或改 `$RemotePort` + nginx `proxy_pass` 两处；再重启 DSH |
| **SSH/隧道** `Permission denied (publickey)` | 公钥没装好/私钥路径错/密钥有口令 | `ssh -v my-vps` 看用了哪把 key；确认服务器 `~/.ssh/authorized_keys` 含对应公钥；Linux 权限 700/600；不要用需交互口令的 key |
| **SSH/隧道** `connect to host ... port 22: Connection timed out` | 安全组没放行 22；SSH 端口不是 22；VPS 关机 | 检查云安全组与 `~/.ssh/config` 的 `Port`；确认 VPS 运行；测试端口连通 |
| **SSH/隧道** `Host key verification failed` | 第一次连接或重装系统后主机密钥变化 | 首次交互执行 `ssh my-vps` 接受指纹；确认确实是自己的服务器后再处理 `known_hosts` |
| **SSH/隧道** 电脑端 `tunnel.active: false` | 脚本未拉起/路径不对/`tunnelPwsh` 不对/脚本执行失败 | 检查字段路径（Windows JSON 双反斜杠）；`tunnelPwsh` 指向存在的 pwsh.exe；手动运行脚本看报错；看 `logs/`；重启 DSH；确认配置在正确用户/DSH_HOME 下 |
| **SSH/隧道** 手动跑脚本报“禁止运行脚本” / 不是 pwsh 7 | 执行策略或用了 powershell 5.1 | 用 PowerShell 7；插件会自己用 `-ExecutionPolicy Bypass -File` 拉起；不要用 powershell.exe 5.1 |
| **SSH/隧道** Linux 脚本报 `\r`/bad interpreter/权限不足 | Windows 换行符、没 chmod、没有 `bash`（或旧内核未注入 `DSH_REMOTE_EFFECTIVE_PORT` 且无 `node` 读取配置端口） | 重新从 git 复制脚本（保持 LF）；`chmod +x`；确保 `bash` 可用；`node` 可选：仅在 `DSH_REMOTE_EFFECTIVE_PORT` 缺失（旧内核未注入）时用于从配置读取 `port` 回退，新内核注入后不调用；需要时安装 nodejs 或使用 DSH Node |
| **SSH/隧道** 改了插件端口后隧道断 | 端口回退不改写 `config.port`；新脚本读 env 自动重连，旧脚本只轮询 `config.port` 可能连错 | 等几秒看 `tunnel.log`；旧脚本按 UPGRADING 更新或固定空闲端口；确认面板 `effectivePort` 与脚本实际目标一致 |
| **SSH/隧道** 状态 `active: true` 但日志为空/公网 502（Linux） | 脚本目录归 root，运行 DSH 的用户不能创建 `logs/` 或写日志，ssh 未真正启动 | `sudo chown -R "$USER:$USER" /opt/dsh-remote`（换成运行 DSH 的用户，或放到用户目录），确认 `logs/` 可写后重启 DSH；看 `tunnel-linux.log` 与 `ssh-*.err.log` |
| **插件** 403 Forbidden / 重定向太多次 | 插件版本旧（早期版本有 iPhone WebKit / SameSite 问题）；旧 Cookie | 升级到最新版并重启 DSH；清除该设备该域名的旧 Cookie，刷新二维码重新扫 |
| **插件** 上传文件 413 | nginx `client_max_body_size` 或插件请求体上限 | 调大 nginx 的 `client_max_body_size`（并重启 nginx）；插件上限见 [CONFIG → 配置说明](CONFIG.md#配置说明) |
| **插件** 昨天能用今天不行 | 电脑睡眠/重启后 DSH 没启动；VPS 重启后 nginx 没自启；网络/IP 变化；证书到期 | 检查 DSH 是否运行；面板/状态；VPS `systemctl status nginx`；`certbot certificates`；看日志与 `tunnel.active` |

通用问题（「这台设备尚未配对」、二维码失效、各入口 Cookie 隔离）见[总览 · 常见问题](README.md#6-常见问题快速版)。

## 7. 安全清单（VPS 特有）

通用规则（公网只接受一次性 token、`allowPublicAccessCode` 保持 `false`、设备丢失在面板移除设备）见[总览 · 安全默认值](README.md#42-安全默认值通用规则)。本渠道特有：

- [ ] 云安全组只对公网开放 22（SSH，尽量限制来源/仅密钥）、80、443；**18766 只监听 127.0.0.1**；不要开放 18765 到公网。
- [ ] VPS 用 SSH 密钥登录；可进一步关闭密码登录（`PasswordAuthentication no`，先确保密钥可用再改）；保持系统更新，不用默认弱密码。
- [ ] 不要把自己的私钥、VPS 密码、真实域名/IP 组合发到公开场合。
- [ ] 证书自动续期正常；不要用自签证书（另一台设备不信任，且易被中间人）。
- [ ] VPS 会终止 TLS、能接触明文流量；请使用你信任的 VPS/云厂商。端到端加密只有 VPN/内网方案（Tailscale tailnet 或局域网）。
- [ ] 定期检查 `/var/log/nginx/` 是否有异常扫描/请求；不需要公网入口时停掉 nginx 站点或关闭 80/443。

## 8. 给 AI Agent 的执行清单（自建服务器）

前置：读完[总览 · 给 AI Agent 的部署规范](README.md#5-给-ai-agent-的部署规范)。本方案涉及服务器和 DNS，**任何删除/覆盖/重启服务器/改防火墙的操作前都必须得到用户明确同意**。

1. 收集参数：域名、VPS SSH 别名（或 `user@host`）、服务器系统、端口（默认 18766）、是否已有 nginx 站点/证书；**不要索要 VPS 密码或私钥内容**；让用户自己配好 SSH 密钥，或把用户电脑上 `ssh my-vps "echo ok"` 验证通过作为前置。
2. 确认域名 A 记录指向 VPS，`dig +short` 能解析；确认安全组允许 80/443/SSH，**不要**允许 18766。DNS 未生效就停下等用户/域名生效，不要盲目签证书。
3. 服务器端：按需安装 nginx/certbot；**先检查 `sudo nginx -T`、现有站点与证书**；用独立站点文件，同名已存在则备份或换唯一名称；用临时 HTTP 配置或既有方式拿证书；套用 `examples/nginx-dsh-remote.conf`（替换域名/证书路径/端口），`nginx -t` 通过后再 reload；不要对不熟悉的现状直接 `rm -rf` 或覆盖整个 nginx 配置。
4. 电脑端：让用户验证 `ssh my-vps "echo ok"`；复制 `start-tunnel.ps1`/`.sh` 到固定路径并设置 `$SshTarget`/`SSH_TARGET`、`$RemotePort`。
   Windows 查 `pwsh.exe` 绝对路径并检查 `tunnelPwsh`；Linux `chmod +x`，把脚本目录 chown 给运行 DSH 的用户并确认 `logs/` 可写。
   先备份配置，合并 `publicBaseUrls`、`publicLabels`：已有 `tunnelScript` 时不覆盖，把本次 VPS 隧道追加进 `tunnels`（`{name:"vps", script:"...", pwsh:"..."}`）；还没有主隧道时可用 `tunnelScript` + `tunnelPwsh`（或同样用 `tunnels` 项）；保留其它字段，校验 JSON；改完让用户在面板点「应用更改」（手改不自动生效）。
5. 应用/重启后读 `remote-control/url.txt`/状态接口（`running:true`、`addresses` 含域名）。插件管理的隧道需 `tunnel.active`/`tunnels[]` 对应项为 `true` **且**看日志确认 SSH 实际连接、VPS `sudo ss -lntp | grep 18766` 只见回环监听；`active: true` 本身不代表连通。
6. 验证 `curl -I https://<域名>/` 应显示配对页（2xx）；WebSocket 不能只靠 `curl` 证明，需让另一台设备的浏览器实际打开会话看实时输出，或至少确认 nginx 含 Upgrade/SSE/关闭 buffering 的配置。
7. 让用户刷新面板二维码，用另一台设备的浏览器蜂窝数据扫码；首次在该域名配对时确认设备数增加；只撤销测试设备。
8. 汇报域名、扫码方式、隧道状态与日志证据、备份路径、如何关闭/回退；失败就给出卡住的分段（DNS/nginx/证书/SSH/插件/DSH）和实际错误日志；不要在公开回复输出访问码、token、私钥或敏感配置值。

**回退/卸载**：先备份配置 → 从配置移除 `publicBaseUrls` 中该域名、`publicLabels` 及本次新增的 `tunnelScript`/`tunnelPwsh`（或仅删对应 `tunnels` 项），有备份则恢复 → 在面板点「应用更改」（或重启 DSH）；VPS 上只移除**本次创建的**站点软链并 `nginx -t && systemctl reload nginx`，保留其它站点；`certbot delete --cert-name <域名>`、关闭安全组 80/443、删除 DNS 记录仅在确认**没有其它服务/站点/证书共用**时执行；不要动 DSH 的设备/状态数据，除非用户明确要求。
