# 03 · 自建服务器（VPS + SSH 反向隧道 + nginx）部署手册

> 面板名称：**外网入口 · 自建服务器**（如果自定义域名想显示这个标签，见下面的 `publicLabels`；`*.sslip.io` 会自动显示这个标签）
> 难度：★★★★ ｜ 成本：一台有公网 IP 的 VPS + 一个域名（可省）｜ 耗时：30–60 分钟
> 适合：想自己掌控全部链路、已经有云服务器和域名的人。**没有 VPS 的话请直接看 [Tailscale Funnel](02-tailscale-funnel.md)，不用为了用手机远程专门买服务器。**

---

## 1. 架构与前提

```text
手机浏览器
   │ HTTPS（443）
   ▼
https://remote.example.com        ← 你的域名，A 记录指向 VPS 公网 IP
   │
VPS（nginx + Let's Encrypt 证书，TLS 终止）
   │ proxy_pass http://127.0.0.1:18766
   │
VPS 上的 sshd  ←────────── SSH 反向隧道（由你电脑上的 ssh 客户端主动建立）
   │                          电脑：ssh -N -T -R 127.0.0.1:18766:127.0.0.1:18765 my-vps
   ▼
你的电脑 127.0.0.1:18765（插件 Rust 内核）──> 本机 DSH 网页端
```

要点：

- **手机只需要访问你的 HTTPS 域名**，不需要安装 VPN 或 App。
- **VPS 只做 HTTPS 终止和转发**；DSH 和插件仍跑在你的电脑上。电脑上的插件端口 `18765` 通过 SSH 反向隧道映射到 VPS 的 `127.0.0.1:18766`。
- **VPS 的 18766 不能对公网开放**，只绑定在 VPS 回环；公网只开 22（SSH，建议限来源/密钥）、80、443。
- 电脑必须开机、DSH 必须运行、SSH 隧道必须在线；三缺一手机就打不开。
- 教程里的 `remote.example.com`、`my-vps`、`18766`、`203.0.113.10` 全是**占位示例**，请换成你自己的。

### 你需要准备

- [ ] 一台 Linux VPS（任意云厂商；示例用 Debian 12 / Ubuntu 22.04+；有 root 或 sudo）
- [ ] 一个域名（或见下面的 sslip.io 备选，不需要自己配置 DNS 记录），能改 DNS 的 A 记录
- [ ] 电脑与 VPS 的 SSH 密钥登录可用（推荐 ed25519 密钥；需要 SSH 客户端）
- [ ] VPS 安全组/防火墙允许入站 **22 / 80 / 443**（SSH 端口如果是自定义的，用你的端口）；**不要开放 18766**
- [ ] 电脑已安装 **v3.2.1** 插件（见 [总览 · 安装插件](README.md#22-windowsdsh-desktop)），且局域网入口已能用
- [ ] Windows 电脑有 **PowerShell 7**（`pwsh.exe`；本机验证 7.6.5）；Linux 电脑用 bash 即可（v3.2.0+ 支持）
- [ ] 建议先完成 [01 · 局域网](01-lan-wifi.md)，出问题时可以先在家里验证手机和插件本身是好的

> **没有域名？** 可以直接使用 `203-0-113-10.sslip.io`（把 VPS 公网 IPv4 的点换成横线）作为主机名。sslip.io 会根据主机名里的 IP **自动解析**，你**不需要也不能**给它添加 A 记录；只要 `dig +short 203-0-113-10.sslip.io` 能返回你的 VPS IP 即可。签发 Let's Encrypt 证书与使用普通域名一样（把 `server_name`、证书路径、scp/Nginx 配置里的域名都换成这个主机名）。注意：sslip.io 不归你所有，第三方 DNS 可用性或限流可能影响访问（尤其频繁重签证书），长期使用还是建议自己的域名。

---

## 2. 第一部分：服务器端（VPS）

下面命令以 Debian/Ubuntu 为例（root 或加 `sudo`）。其它发行版用对应的包管理器和路径。

### 2.1 DNS：把域名指向 VPS

在域名注册商/DNS 服务商处添加：

| 类型 | 主机记录 | 记录值 |
|---|---|---|
| A | `remote`（即 `remote.example.com`） | `203.0.113.10`（你的 VPS 公网 IPv4） |

- 如果服务器有可用的 IPv6，也加 AAAA；否则**不要**加 AAAA（否则部分手机会优先走 IPv6 而超时）。
- 等待解析生效并验证：
  ```bash
  dig +short remote.example.com
  # 或 nslookup remote.example.com
  ```
  应返回你的 VPS 公网 IP；全球生效通常几分钟，最长可能几十分钟。
- 生效前不要急着申请证书，Let's Encrypt 校验会失败。

### 2.2 SSH 登录 VPS 并安装 nginx / certbot

```bash
ssh root@203.0.113.10    # 换成你的实际用户@VPS 地址/别名
sudo apt update
sudo apt install -y nginx certbot python3-certbot-nginx
sudo systemctl enable --now nginx
sudo mkdir -p /var/www/certbot
```

> 若已有 nginx 在运行其它网站，**不要覆盖现有站点**：只新增一个站点配置文件，并确保 `server_name` 是你给这个入口用的独立子域名。

### 2.3 先用 HTTP 配置签下证书

证书签发走 `webroot` 方式。为了避免覆盖已有站点，临时配置使用独立文件名 `/etc/nginx/sites-available/dsh-remote-acme.conf`（把域名换成你的；若该文件名也已存在，换一个更独特的名字并同步改下面的软链）：

```bash
sudo tee /etc/nginx/sites-available/dsh-remote-acme.conf >/dev/null <<'EOF'
server {
    listen 80;
    listen [::]:80;
    server_name remote.example.com;

    location /.well-known/acme-challenge/ {
        root /var/www/certbot;
    }
    location / {
        return 404;
    }
}
EOF
sudo ln -sf /etc/nginx/sites-available/dsh-remote-acme.conf /etc/nginx/sites-enabled/dsh-remote-acme.conf
sudo nginx -t && sudo systemctl reload nginx
```

> 如果已有站点使用 80 且 `server_name` 相同，先和用户确认/停用冲突站点；不要直接覆盖别人的配置。

然后申请证书（会写入 `/etc/letsencrypt/live/remote.example.com/`）：

```bash
sudo certbot certonly --webroot -w /var/www/certbot \
  -d remote.example.com \
  --agree-tos -m you@example.com --no-eff-email
```

检查证书文件确实存在，然后移除刚才的临时 HTTP 站点（它只用于 ACME 验证）：

```bash
sudo ls -l /etc/letsencrypt/live/remote.example.com/
sudo rm /etc/nginx/sites-enabled/dsh-remote-acme.conf /etc/nginx/sites-available/dsh-remote-acme.conf
```

> 如果 `certbot` 提示无法验证域名：确认 DNS 已生效、VPS 安全组/防火墙放行 80、没有别的服务占用 80。查看 `/var/log/letsencrypt/letsencrypt.log`。

### 2.4 换成带 HTTPS 和 WebSocket 的正式 nginx 配置

用仓库里的示例 [examples/nginx-dsh-remote.conf](../examples/nginx-dsh-remote.conf) 作为模板（它已经处理了 DSH 需要的 WebSocket Upgrade、SSE 流式不缓冲、长连接超时）。先把模板从电脑传到 VPS（在电脑终端执行，`my-vps` 是你的 SSH 别名）：

```bash
scp /path/to/dsh-remote-control/examples/nginx-dsh-remote.conf my-vps:/tmp/nginx-dsh-remote.conf
# Windows PowerShell（先 cd 到仓库根目录，避免 C: 被误认为远程主机）：
# cd C:\src\dsh-remote-control
# scp .\examples\nginx-dsh-remote.conf my-vps:/tmp/nginx-dsh-remote.conf
```

然后在 VPS 上安装并编辑：

```bash
# 先检查目标文件名是否已存在：若已存在，说明可能有别的站点在用。
# 先备份，或者换一个唯一文件名（如 dsh-remote-<子域名>.conf，并同步修改下面的命令）：
sudo ls -l /etc/nginx/sites-available/dsh-remote.conf 2>/dev/null || true
if [ -e /etc/nginx/sites-available/dsh-remote.conf ]; then
  sudo cp -a /etc/nginx/sites-available/dsh-remote.conf \
    /etc/nginx/sites-available/dsh-remote.conf.bak-$(date +%F-%H%M%S)
fi

sudo cp /tmp/nginx-dsh-remote.conf /etc/nginx/sites-available/dsh-remote.conf
sudo nano /etc/nginx/sites-available/dsh-remote.conf
```

（不想用 scp 也可以直接在 VPS 上 `sudo nano /etc/nginx/sites-available/dsh-remote.conf`，把仓库里的配置内容粘贴进去，再替换域名。）

> 同一个 `sites-enabled/dsh-remote.conf` 软链也可能已被其它站点占用；不要覆盖或删除不属于本次部署的文件。若发现冲突，换一个唯一的站点文件名即可。

需要改的地方：

- 所有 `remote.example.com` → 你的域名（`server_name` 两处、证书路径两处）。
- `proxy_pass http://127.0.0.1:18766;` → 若你改过 SSH 隧道远端端口，一起改。
- `client_max_body_size 64m;` 可按需调大（插件内核上限 128 MiB）。
- 如果 `nginx -t` 报 **找不到 `options-ssl-nginx.conf` 或 `ssl-dhparams.pem`**：把包含它们的两行删除，换成 `ssl_protocols TLSv1.2 TLSv1.3;` 即可（这些文件通常由 `python3-certbot-nginx` 提供）。

检查并重载：

```bash
sudo nginx -t && sudo systemctl reload nginx
```

确认 nginx 正在监听 80/443：

```bash
sudo ss -lntp | grep -E ':80|:443'
```

### 2.5 防火墙 / 安全组

- 云厂商安全组入站规则：只放行 **22**（或你的 SSH 端口）、**80**、**443**；**不要**放行 18766。
- 服务器本机若启用了 ufw：
  ```bash
  sudo ufw allow OpenSSH
  sudo ufw allow 'Nginx Full'
  sudo ufw status
  ```
- 不需要也不要在 VPS 上运行 DSH 或登录账号；VPS 只是反代。

### 2.6 证书自动续期

Let's Encrypt 证书 90 天有效，certbot 安装后通常自带 systemd timer。验证：

```bash
systemctl list-timers | grep -i certbot || true
sudo certbot renew --dry-run
```

如果没有自动续期机制，加一条 cron 或 systemd timer 定期执行 `certbot renew --quiet` 并 reload nginx。

---

## 3. 第二部分：电脑端（建立 SSH 反向隧道）

### 3.1 配置 SSH 密钥登录

**Windows（PowerShell）**：

```powershell
# 如果还没有密钥，生成一把（一路回车，建议不设口令；如设了口令需要 ssh-agent）
ssh-keygen -t ed25519 -f "$env:USERPROFILE\.ssh\id_ed25519" -C "dsh-remote"

# 把公钥装到服务器（这一步会要求输入一次 VPS 登录密码；也可让云控制台添加）
Get-Content "$env:USERPROFILE\.ssh\id_ed25519.pub" | ssh root@203.0.113.10 "mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
```

**Linux / macOS**：

```bash
ssh-keygen -t ed25519 -C "dsh-remote"      # 如已有 ~/.ssh/id_ed25519 可跳过
ssh-copy-id root@203.0.113.10              # 或把公钥手动追加到服务器 ~/.ssh/authorized_keys
```

然后编辑 `~/.ssh/config`（Windows：`notepad $env:USERPROFILE\.ssh\config`；Linux：`~/.ssh/config`）：

```sshconfig
Host my-vps
    HostName 203.0.113.10
    User root
    IdentityFile ~/.ssh/id_ed25519
    ServerAliveInterval 30
    ServerAliveCountMax 3
```

Linux 上确保权限正确：

```bash
chmod 700 ~/.ssh
chmod 600 ~/.ssh/config ~/.ssh/id_ed25519
```

验证 **免密登录**：

```bash
ssh my-vps "echo ok"          # 应输出 ok，不询问密码
ssh -N -T my-vps              # 应静默挂起、不报错；按 Ctrl+C 结束
```

> 如果仍然要求密码/密钥口令：检查公钥是否写入服务器 `~/.ssh/authorized_keys`、私钥路径/权限、是否设置了 passphrase（可以 `ssh-add` 或重新生成无口令密钥）。脚本使用 `BatchMode=yes`，**不会**弹出密码提示；必须做到免密。

### 3.2 复制并修改隧道监督脚本

插件会在启动时拉起这个脚本，带上 `-ParentPid <内核 PID>`；脚本会保持 SSH 隧道、断线自动重连、监听插件配置里的端口变化，并在 DSH/插件退出时一起退出。**你不需要手动常驻运行它**。

**Windows**：

```powershell
New-Item -ItemType Directory -Force C:\dsh-remote | Out-Null
Copy-Item "C:\src\dsh-remote-control\examples\start-tunnel.ps1" C:\dsh-remote\start-tunnel.ps1
notepad C:\dsh-remote\start-tunnel.ps1
```

把文件顶部的设置改成你的：

```powershell
$SshTarget = 'my-vps'       # 与 ~/.ssh/config 里的 Host 一致，或 user@host
$RemotePort = 18766         # VPS 上 127.0.0.1:18766，与 nginx proxy_pass 一致
$LocalHost = '127.0.0.1'    # 一般不改
```

保存。确认 PowerShell 路径（写进插件配置用）：

```powershell
(Get-Command pwsh).Source
# 常见：C:\Program Files\PowerShell\7\pwsh.exe
```

> 脚本需要 PowerShell 7.x（`#requires -Version 7.0`）；本仓库在 7.6.5 上验证。**不要用 Windows 自带的 powershell.exe 5.1**。脚本日志会写到 `C:\dsh-remote\logs\tunnel.log`。

**Linux**：

```bash
sudo mkdir -p /opt/dsh-remote
sudo cp ~/dsh-remote-control/examples/start-tunnel.sh /opt/dsh-remote/start-tunnel.sh
sudo chmod +x /opt/dsh-remote/start-tunnel.sh

# 重要：脚本是由「运行 DSH 的普通用户」启动的（不是 root）。
# 它必须在自己的目录里创建 logs/ 并写日志；否则 SSH 隧道可能根本无法启动。
# 把目录交给运行 DSH 的用户（下面的 $USER 是当前登录用户；若 DSH 以别的用户运行，换成那个用户）：
sudo chown -R "$USER:$USER" /opt/dsh-remote
mkdir -p /opt/dsh-remote/logs
touch /opt/dsh-remote/logs/.write-test && rm /opt/dsh-remote/logs/.write-test && echo "logs writable"

nano /opt/dsh-remote/start-tunnel.sh
```

如果不想用 `/opt`，也可以把脚本放到运行 DSH 的用户自己的目录（如 `~/.local/share/dsh-remote/`），并把配置里的 `tunnelScript` 改成对应绝对路径；关键是**该用户对脚本所在目录及其 `logs/` 有写权限**。

改文件开头的：

```bash
SSH_TARGET="${DSH_TUNNEL_SSH_TARGET:-my-vps}"    # 你的 SSH Host 别名，或 user@host
REMOTE_PORT="${DSH_TUNNEL_REMOTE_PORT:-18766}"  # 与 nginx 的 proxy_pass 一致
```

也可以不改脚本、用环境变量覆盖（`DSH_TUNNEL_SSH_TARGET` 等）；最省事是直接改默认值。日志位于脚本旁的 `logs/tunnel-linux.log`、`logs/hk-ssh-*.out.log`、`logs/hk-ssh-*.err.log`；**如果 `logs/` 不存在或为空，先检查目录权限/属主**（见排查表）。脚本需要 `bash` 和 `node`（用于读取插件端口；没有 node 时回退 18765）。

### 3.3 修改插件配置

**先完全退出 DSH**（Windows 托盘退出；Linux 停掉 `dsh web`），备份配置文件，然后把下面的字段**合并**进现有配置的 `config` 对象。

Windows 配置 `%USERPROFILE%\.dsh\remote-control-config.json`：

```json
{
  "config": {
    "publicBaseUrls": [
      "https://remote.example.com"
    ],
    "publicLabels": {
      "remote.example.com": "自建服务器"
    },
    "tunnelScript": "C:\\dsh-remote\\start-tunnel.ps1",
    "tunnelPwsh": "C:\\Program Files\\PowerShell\\7\\pwsh.exe"
  }
}
```

Linux 配置 `$DSH_HOME/remote-control-config.json`：

```json
{
  "config": {
    "publicBaseUrls": [
      "https://remote.example.com"
    ],
    "publicLabels": {
      "remote.example.com": "自建服务器"
    },
    "tunnelScript": "/opt/dsh-remote/start-tunnel.sh",
    "tunnelPwsh": ""
  }
}
```

注意事项：

- **只示例了要改的字段**，不要把整份文件替换成上面这样；保留已有的 `enabled`、`port`、`accessCode`、其它 `publicBaseUrls`/`tunnels` 等。
- JSON 中的 Windows 路径反斜杠要双写：`C:\\dsh-remote\\start-tunnel.ps1`。
- 如果 `publicBaseUrls` 已有其它入口，数组里保留它们并追加这个域名。
- 你已经有一个主隧道用 `tunnelScript` 时，第二个隧道应放进 `tunnels` 数组（每项 `{name, script, pwsh}`）；只配这一个 VPS 时用 `tunnelScript` 即可。
- 改完用 JSON 工具校验；重启 DSH。
- **只配一个公网入口时不需要额外加 `tunnels`**；`tunnelScript` 就是主隧道。
- 端口：`port` 是电脑本机插件端口（默认 18765）；`$RemotePort`/nginx 的 18766 是 VPS 端隧道入口端口，两者不要混淆。

### 3.4 启动并确认隧道被插件拉起

重新启动 DSH Desktop / `dsh web`，等待 10–15 秒（首次 SSH 连接 + 插件拉起需要几秒）。检查：

1. **面板**：设置 → 远程控制，应出现 **外网入口 · 自建服务器**（若未设置 `publicLabels`，自定义域名可能显示为其它标签，但二维码可用）；已配对的局域网入口也还在。
2. **插件状态接口**：
   - `running: true`
   - `tunnel.active: true`（及 `tunnel.pid`；如果用了 `tunnels`，看对应项的 `active`）
   - `addresses` 含 `https://remote.example.com`

   > **注意：`tunnel.active` 只代表监督脚本进程存活，不代表 SSH 隧道已连通**。必须同时看电脑端日志里是否有 `connecting:`/SSH 连接记录，以及 VPS 上 `127.0.0.1:18766` 是否真的在监听。Linux 上如果 `/opt/dsh-remote` 归 root、DSH 用户写不了 `logs/`，可能出现 `active: true` 但日志为空、公网 502 的情况。
3. **VPS 上**：
   ```bash
   sudo ss -lntp | grep 18766
   ```
   应能看到 `sshd` 监听 `127.0.0.1:18766`（不是 `0.0.0.0`）。
4. **公网验证**（在手机蜂窝数据或任意外部网络也可以）：
   ```bash
   curl -I https://remote.example.com/
   ```
   应返回 `HTTP/2 200`（或 200）并显示配对页/跳转；如果是 502 见排查。
5. **WebSocket / 实时性**：用手机扫码进入 DSH 后打开一个会话，发一条消息，确认能流式更新；如果页面能加载但消息不更新，检查 nginx 是否用了示例里的 Upgrade 配置。

---

## 4. 配对与使用

1. 在面板找到 **外网入口 · 自建服务器**，点刷新，用手机系统相机扫码。
2. 首次必须先扫码配对；直接打开 `https://remote.example.com/` 会看到“公网入口请使用一次性配对链接或二维码”，这是正常的。
3. 配对成功后把 `https://remote.example.com/` 加入手机书签；刷新/切后台应保持登录。
4. 每个入口独立 Cookie：局域网、这个域名、Tailscale、Cloudflare 各自都要扫一次码。
5. 测试时建议手机关闭 Wi-Fi 用蜂窝数据，以确认走的是公网链路。

---

## 5. 日常维护

- **电脑端必须运行**：DSH + 插件 + 插件拉起的 SSH 脚本。DSH 退出时脚本和 ssh 子进程也会被回收（这是设计行为）；重新打开 DSH 会自动重连。
- **电脑睡眠/网络断开**：隧道断开，脚本会在 5 秒后自动重连；电脑唤醒且网络恢复后通常自动恢复，若没有，重启 DSH 或检查日志。
- **VPS 重启**：nginx 需为开机自启（`systemctl enable nginx`）；SSH 隧道由电脑端自动重连，VPS 恢复后几秒到几十秒恢复。
- **端口变化**：
  - 电脑插件端口 `port` 变了（18765 被占用会自动换）：`start-tunnel.ps1` / `start-tunnel.sh` 会自动读取新端口重连；nginx 不用改（它连 18766）。
  - 改了脚本的 `$RemotePort`：nginx 的 `proxy_pass` 要同步改，重启 nginx 和 DSH。
- **DSH 更新/插件更新**：重启 DSH，确认新内核重新拉起隧道；看面板 `tunnel.active`，**并**看 `logs/` 是否有新的连接日志、VPS 上 `18766` 是否恢复监听。更新前备份配置和自定义脚本（它们在插件目录之外或在 `examples` 副本里，插件更新不会覆盖你的副本）。
- **证书续期**：`certbot renew --dry-run` 验证；证书过期会导致手机 HTTPS 打不开。
- **关闭入口**：在 DSH 面板把设备移除（可选）；电脑端关闭 DSH 即停止隧道；服务器端可停用**本次部署创建的**站点软链（`sudo rm /etc/nginx/sites-enabled/<你创建的站点名> && sudo systemctl reload nginx`），需要时再恢复。**只有确认这台 VPS 没有其它站点/服务在用 80/443、也没有其它证书/DNS 依赖时**，才关闭安全组 80/443、删除证书或 DNS 记录；否则会影响其它网站。停用前可用 `sudo nginx -T`、`sudo certbot certificates` 检查依赖。
- **日志**：
  - Windows 电脑：`C:\dsh-remote\logs\tunnel.log`、`ssh-*.out.log`、`ssh-*.err.log`
  - Linux 电脑：`/opt/dsh-remote/logs/tunnel-linux.log`、`hk-ssh-*.out.log`、`hk-ssh-*.err.log`
  - VPS：`sudo tail -f /var/log/nginx/access.log /var/log/nginx/error.log`
  - 插件状态/日志：面板、`remote-control-url.txt`、DSH 进程输出（取决于启动方式）

---

## 6. 排查表

| 现象 | 可能原因 | 怎么查 / 怎么修 |
|---|---|---|
| 公网返回 502 Bad Gateway | SSH 隧道没建立 / DSH 没运行 / 端口不对 | VPS：`ss -lntp \| grep 18766`、`tail -n 50 /var/log/nginx/error.log`；电脑：看 `tunnel.log`，`ssh my-vps "echo ok"` 测免密，确认 `tunnel.active` 和 `http://127.0.0.1:18765/` 有响应，DSH 在运行 |
| 502 且日志 `connect() failed (111: Connection refused)` | VPS 18766 没有监听（隧道断了） | 看电脑端 `tunnel.log` 的 SSH 错误；手动跑 `ssh -N -T my-vps` 看是否报错；`tunnel.active` 是否 false；重启 DSH |
| 502 且 ssh 报 `remote port forwarding failed for listen port 18766` | VPS 上旧 SSH 会话仍占着 18766，或端口被别的东西占用 | VPS：`sudo ss -lntp \| grep 18766`，结束陈旧 ssh 会话（`ps aux \| grep sshd`）或改 `$RemotePort` + nginx `proxy_pass` 两处为新端口；再重启 DSH |
| `Permission denied (publickey)` | 公钥没装好/私钥路径错/密钥有口令 | 用 `ssh -v my-vps` 看用了哪把 key；确认服务器 `~/.ssh/authorized_keys` 含对应公钥；Linux 权限 700/600；不要用需要交互口令的 key（脚本是 BatchMode） |
| `ssh: connect to host ... port 22: Connection timed out` | 安全组没放行 22；SSH 端口不是 22；VPS 关机 | 检查云安全组与 `~/.ssh/config` 的 `Port`；确认 VPS 运行；`telnet 203.0.113.10 22` 测试 |
| `Host key verification failed` | 第一次连接或重装系统后主机密钥变化 | 首次连接交互执行 `ssh my-vps` 接受指纹；确认确实是自己的服务器后再处理 `known_hosts` |
| nginx `unknown "dsh_connection_upgrade" variable` | 示例里的 `map` 没被加载 | 确认配置在 `/etc/nginx/sites-enabled/`（http 上下文）；or 把 map 移入 `http {}`；`sudo nginx -t` |
| `nginx: [emerg] cannot load certificate` | 证书路径/域名不对，或证书没签发成功 | 检查 `/etc/letsencrypt/live/<你的域名>/fullchain.pem` 存在；域名、路径一致；检查 certbot 日志 |
| `certbot` 验证失败 | DNS 未生效；80 被安全组拦；80 端口 webroot 路径不对 | `dig +short` 确认解析；安全组放行 80；`/var/www/certbot` 存在且 nginx 临时配置里的 ACME location 正确；看 `/var/log/letsencrypt/letsencrypt.log` |
| nginx `nginx -t` 报缺 `options-ssl-nginx.conf` / `ssl-dhparams.pem` | certbot 没生成这两个文件 | 把示例里的两行 include/ssl_dhparam 删掉，换成 `ssl_protocols TLSv1.2 TLSv1.3;`（或安装 `python3-certbot-nginx`）后重跑 `nginx -t` |
| 打开是 404 / 默认站点 | `server_name` 不对，或请求到了别的 nginx 站点 | 检查 `server_name your.domain`、DNS、`sudo nginx -T \| grep server_name`；不要覆盖已有站点；重启 nginx |
| 页面能开但消息不实时 / WebSocket 断开 | nginx 缺 Upgrade/Connection 头、开启了 buffering、超时太短 | 使用示例配置里的 `proxy_http_version 1.1`、Upgrade/Connection、`proxy_buffering off`、`proxy_read_timeout 3600s`；改完 reload |
| 手机显示“这台手机还没有获得访问权限” | 打开了根网址但没有扫码配对 | 正常；回面板点刷新，扫「自建服务器」入口的二维码；公网不接受访问码 |
| 扫码提示“配对链接已失效” | 二维码过期（30 分钟）或已使用过 | 回面板刷新二维码，重新扫；不要用旧截图/旧链接 |
| 403 Forbidden / 页面重定向太多次 | 插件版本旧（v3.2.0 及以前有 iPhone WebKit / SameSite 问题） | 升级到 v3.2.1+ 并重启 DSH；清除手机该域名的旧 Cookie，刷新二维码重新扫 |
| 上传文件 413 | nginx `client_max_body_size` 或插件 128 MiB 限制 | 调大 nginx 的 `client_max_body_size`（并重启 nginx）；插件硬上限 128 MiB |
| 电脑端 `tunnel.active: false` | 脚本未拉起/路径不对/`tunnelPwsh` 不对/脚本执行失败 | 检查配置字段路径（Windows JSON 双反斜杠）；`tunnelPwsh` 指向存在的 pwsh.exe；手动运行脚本看报错；看 `logs/`；重启 DSH；确认配置在正确用户/DSH_HOME 下 |
| Windows 手动跑脚本报“禁止运行脚本” | 执行策略或不是 pwsh 7 | 用 PowerShell 7 运行；插件会自己用 `-ExecutionPolicy Bypass -File` 拉起，不会依赖你终端策略；不要用 powershell.exe 5.1 |
| Linux 脚本报 `\r`/bad interpreter/权限不足 | Windows 换行符、没 chmod、没有 bash/node | 重新从 git 复制脚本（保持 LF）；`chmod +x`；确保 `bash` 和 `node` 可用（用于读取配置端口）；`sudo apt install -y nodejs` 或使用 DSH Node |
| 改了插件端口后隧道断 | 脚本会自动读取新端口重连，但 nginx 仍指向 18766（不变）；需等待重连 | 等 5–10 秒看 `tunnel.log`；如果手动脚本没配这个逻辑，用仓库最新 `start-tunnel`；确认电脑端配置 `port` 与实际监听一致 |
| 状态 `active: true` 但日志为空/公网 502（Linux） | 脚本目录归 root，运行 DSH 的用户不能创建 `logs/` 或写日志，ssh 未真正启动 | 用 `sudo chown -R "$USER:$USER" /opt/dsh-remote`（换成运行 DSH 的用户；或把脚本放到用户自己的目录），确认 `logs/` 可写后重启 DSH；查看 `logs/tunnel-linux.log` 与 `hk-ssh-*.err.log`；不要只看 `tunnel.active` |
| 昨天能用今天不行 | 电脑睡眠/重启后 DSH 没启动；VPS 重启后 nginx 没自启；网络/IP 变化；证书到期 | 检查 DSH 是否运行；面板/状态；VPS `systemctl status nginx`；`certbot certificates`；看日志与 `tunnel.active` |

> 排查时先把链路拆成三段：**手机 → nginx（公网 HTTPS）**、**nginx → 18766（SSH 隧道）**、**SSH → 电脑 18765（插件/DSH）**。每段分别用 `curl`、`ss`、日志验证，不要同时改多处。

---

## 7. 安全清单

- [ ] 云安全组只对公网开放 22（SSH，尽量限制来源/仅密钥）、80、443；**18766 只监听 127.0.0.1**；不要开放 18765 到公网。
- [ ] VPS 使用 SSH 密钥登录；可进一步关闭密码登录（`PasswordAuthentication no`，先确保密钥可用再改，避免把自己锁在外面）；保持系统更新。
- [ ] 不要使用默认弱密码；不要把自己的私钥、VPS 密码、本教程里的真实域名/IP 组合发到公开场合。
- [ ] 域名 HTTPS 证书自动续期正常；不要用自签证书（手机不信任，且容易被中间人）。
- [ ] VPS 会终止 TLS，能接触明文流量；请使用你信任的 VPS/云厂商。真正端到端只有 VPN/内网方案（Tailscale tailnet 或局域网）。
- [ ] 插件公网入口只接受一次性二维码 token（`allowPublicAccessCode` 保持 `false`）；不要把 DSH 的访问码设为公网可用。
- [ ] 手机丢失时：面板移除设备；必要时修改 `accessCode` 并重启 DSH，或更换入口/删除状态文件。
- [ ] 定期检查 `/var/log/nginx/` 是否有异常扫描/请求；不需要公网入口时停掉 nginx 站点或关闭 80/443。

---

## 8. 给 AI Agent 的执行清单（自建服务器）

前置：读完 [总览 · 给 AI Agent 的部署规范](README.md#5-给-ai-agent-的部署规范)。本方案涉及服务器和 DNS，**任何删除/覆盖/重启服务器/改防火墙的操作前都必须得到用户明确同意**。

1. 收集参数：域名、VPS SSH 别名（或 `user@host`）、服务器系统、端口（默认 18766）、是否已有 nginx 站点/证书；**不要索要 VPS 密码或私钥内容**；让用户自己把 SSH 密钥配好，或把用户电脑上 `ssh my-vps "echo ok"` 验证通过作为前置。
2. 确认域名 A 记录指向 VPS，`dig +short` 能解析；确认安全组允许 80/443/SSH，**不要**允许 18766。若 DNS 未生效，停下等用户/域名生效，不要盲目签发证书。
3. 服务器端：安装 nginx/certbot（若未装）；**先检查 `sudo nginx -T`、现有站点与证书**；为本次入口使用独立站点文件，不覆盖已有同名文件（已存在则备份或换唯一名称）；用临时 HTTP 配置或既有方式拿到证书；替换为 `examples/nginx-dsh-remote.conf`（替换域名/证书路径/端口）；`nginx -t` 通过后再 reload；不要对不熟悉的现状直接 `rm -rf` 或覆盖整个 nginx 配置。
4. 电脑端：让用户验证 `ssh my-vps "echo ok"`；复制 `start-tunnel.ps1` / `.sh` 到固定路径并设置 `$SshTarget`/`SSH_TARGET`、`$RemotePort`；Windows 找到 `pwsh.exe` 绝对路径并检查 `tunnelPwsh`；Linux `chmod +x`，并把脚本目录 **chown 给运行 DSH 的用户**、确认 `logs/` 可写（DSH 用户不能写日志时 ssh 不会真正启动）；先完全退出 DSH，备份配置，合并 `publicBaseUrls`、`publicLabels`：
   - 若配置里**已有** `tunnelScript`（已有别的入口在用），不要覆盖它，把本次 VPS 隧道作为 `tunnels` 数组的新项追加（`{name:"vps", script:"...", pwsh:"..."}`）；
   - 若还没有主隧道，可以设置 `tunnelScript` + `tunnelPwsh`（或同样用 `tunnels` 项）；
   - 保留其它字段，校验 JSON。
5. 重启 DSH；等待；读取 `remote-control-url.txt`/状态接口（`running:true`、`addresses` 含域名）。若用插件管理的隧道，确认 `tunnel.active`/`tunnels[]` 对应项为 `true` **并且**看日志确认 SSH 实际连接、VPS 上 `sudo ss -lntp | grep 18766` 只见回环监听。`active: true` 本身不代表连通。
6. 验证 `curl -I https://<域名>/` 返回配对页（2xx）；WebSocket 不是仅靠 `curl` 能证明，需让用户在手机上实际打开会话并观察实时输出，或至少确认 nginx 配置包含 Upgrade/SSE/关闭 buffering 的设置。
7. 让用户刷新面板二维码，用手机关闭 Wi-Fi 的蜂窝数据扫码；首次在该域名配对时确认设备数增加；只撤销测试设备。
8. 汇报：域名、扫码方式、隧道状态与日志证据、备份路径、如何关闭/回退；若任何一步失败，给出卡住的分段（DNS/nginx/证书/SSH/插件/DSH）和实际错误日志，不要虚报成功。不要在公开回复中输出访问码、token、私钥或完整服务器配置中的敏感值；向用户本人汇报域名可以，但不要写入公开文档/示例。

**回退/卸载**：完全退出 DSH → 从配置移除 `publicBaseUrls` 中该域名、`publicLabels` 及本次新增的 `tunnelScript`/`tunnelPwsh`（或仅删除对应 `tunnels` 项），恢复备份（如果有）→ 重启 DSH；VPS 上只移除**本次创建的**站点软链并 `nginx -t && systemctl reload nginx`，保留其它站点；`certbot delete --cert-name <域名>`、关闭安全组 80/443、删除 DNS 记录都仅在确认**没有其它服务/站点/证书共用**时执行（先看 `sudo nginx -T`、`sudo certbot certificates`）；不要动 DSH 的设备/状态数据，除非用户明确要求。
