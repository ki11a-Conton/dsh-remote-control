# 04 · Cloudflare Tunnel 部署手册

> 面板名称：**公网入口 · Cloudflare Tunnel**（示例配置在 `publicLabels` 中写入该名称；未配置 `publicLabels` 时按默认规则显示「公网入口 · <主机名>」）
> 难度：★★★ ｜ 成本：免费 Cloudflare 套餐 + 一个你自己的域名（域名本身可能要花钱）｜ 耗时：15–30 分钟
> 适合**已经有域名、并且域名 DNS 托管在 Cloudflare** 的人。没有域名或不想折腾 DNS，直接用 [Tailscale Funnel](02-tailscale-funnel.md)。

Cloudflare Tunnel 让你**不用公网 IP、不用在路由器开端口**，就获得一个固定的 `https://<你的域名>` HTTPS 入口：电脑上的 `cloudflared` 主动连接 Cloudflare，Cloudflare 把公网请求转回电脑的 18765 端口。

## 1. 它是怎么工作的

- 另一台设备的浏览器（蜂窝/Wi-Fi）→ HTTPS → `https://dsh.example.com`（DNS 托管在 Cloudflare，CNAME 指向隧道）。
- → Cloudflare 边缘（TLS 终止）→ cloudflared（电脑上的连接器，主动出站，无需公网 IP）。
- → `127.0.0.1:18765`（插件 Rust 内核）→ DSH 网页端。

- 电脑只需能**出站**访问 Cloudflare；家庭路由器不需要端口映射。
- 域名 DNS 必须托管在 Cloudflare（nameserver 改成 Cloudflare 分配的两台，状态变为 Active）。
- 必须使用**命名隧道（Named Tunnel）**；不要用 `trycloudflare.com` 的临时 quick tunnel（地址随机、可能被限流，不适合长期）。
- 电脑睡眠/关机、DSH 关闭、`cloudflared` 掉线时链接打不开；Cloudflare 侧显示连接器离线（常见错误 1033）。

## 2. 准备清单

- [ ] 一个**你自己的域名**（推荐），或一个 Cloudflare 认可的免费子域名（见下方说明）
- [ ] Cloudflare 账号（免费套餐即可）；能修改域名的 DNS nameserver（在域名注册商处）
- [ ] 电脑安装 `cloudflared`；电脑已按[总览 · 安装插件](README.md#2-所有入口共用安装插件)装好最新版插件，局域网入口已配好
- [ ] Windows 需 PowerShell 7（示例脚本需要 7.x）；Linux 用 bash；另一台设备的浏览器无需安装 Cloudflare App

> **关于免费二级域名：** Cloudflare 的 “Add a site” 只接受处于 Public Suffix List（PSL）的域名。免费注册的二级/三级域名常不在 PSL 中，或者服务商不允许改 NS，会提示 “not a registered domain” / 无法激活。**如果你的域名加不进 Cloudflare，就不能走这个渠道**——换一个自己的域名，或改用 Tailscale Funnel / 自建服务器。不要买陌生人的“代托管”域名。
>
> **没有域名/不想买域名**：直接看 [02 · Tailscale Funnel](02-tailscale-funnel.md)，不需要这里任何步骤。

## 3. 第一步：把域名接入 Cloudflare

> **切换 NS 会影响整个域名**：Cloudflare 会接管这个域名（zone）下的**所有** DNS 记录。如果域名已用于网站、邮箱或其它服务，先把现有 DNS 记录（A / AAAA / CNAME / MX / TXT / SRV / CAA 等）导出或截图，并在 Cloudflare 里逐项核对/补全后再切 NS；自动扫描不保证找全 MX/TXT 等记录。如果启用了 **DNSSEC**，通常需要先在原 DNS 服务商移除 DS 记录（并等 TTL 过期），切换后再到 Cloudflare 开启 DNSSEC，否则解析可能失败。**不想迁移现有业务时，给入口用专用的新子域名或新域名，不要拿承载其它服务的主域名直接切。** 官方步骤：<https://developers.cloudflare.com/dns/zone-setups/full-setup/setup/>

切 NS 前确认：

1. 已导出/截图全部现有 DNS 记录，并准备好补全到 Cloudflare。
2. 已处理 DNSSEC（先在原服务商移除 DS 并等 TTL）。
3. 已和用户确认迁移方案；若域名承载其它业务且不想迁移，改用专用子域名/新域名，或改用 Tailscale Funnel。

操作步骤：

1. 登录 <https://dash.cloudflare.com> → **Add a site / 添加站点** → 输入域名（例如 `example.com`）→ 选 **Free** 套餐。
2. Cloudflare 给出两台 nameserver（形如 `xxx.ns.cloudflare.com`、`yyy.ns.cloudflare.com`）；到域名注册商后台把域名的 NS 改成这两台。
3. 等待 Cloudflare 检查（几分钟到几小时），状态变为 **Active** 后才能继续。检查：`dig NS example.com +short`。域名是在 Cloudflare Registrar 买的，NS 通常已自动托管，可跳过。
4. 激活后在 Cloudflare DNS 面板核对原有记录（尤其 MX、TXT、其它 A/CNAME）是否已迁移；Tunnel 的 `route dns` 或 Zero Trust 面板会为 `dsh.example.com` 创建 DNS 记录。
   - 本教程用 **`dsh.example.com`**（单层子域名）作为例子；多级子域名（如 `a.b.example.com`）可能需要 Cloudflare 高级证书（付费），不建议用。
   - DNS 记录由 `cloudflared tunnel route dns` 自动创建为 CNAME（指向 `<UUID>.cfargotunnel.com`）并自动开启代理（橙色云），不要手动删掉。

## 4. 第二步：安装 cloudflared（电脑端）

**Windows**：

```powershell
# 方式 1：winget（安装后重开终端让 PATH 生效）
winget install --id Cloudflare.cloudflared -e
# 方式 2：从 GitHub Releases 下载 cloudflared-windows-amd64.exe
# https://github.com/cloudflare/cloudflared/releases
# 将其放到 PATH 中，或放到 C:\Program Files\cloudflared\cloudflared.exe
```

**Linux**：

```bash
# Debian / Ubuntu 示例（其他发行版见 Cloudflare 官方安装文档）
curl -L --output /tmp/cloudflared.deb \
  https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb
sudo dpkg -i /tmp/cloudflared.deb
```

验证 `cloudflared --version`。提示找不到命令时重开终端或用完整路径；Windows 示例脚本按此顺序查找，也可直接改脚本里的候选路径或放进这些目录：

1. `PATH` 里的 `cloudflared.exe`
2. `C:\Program Files\cloudflared\cloudflared.exe`
3. `C:\Program Files (x86)\cloudflared\cloudflared.exe`

> 安装方式以 Cloudflare 官方文档为准：<https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/>

## 5. 第三步：创建命名隧道并配置 cloudflared

### 5.1 登录并创建隧道（需要用户在浏览器里授权一次）

```bash
cloudflared tunnel login
```

- 会打开浏览器；选择你的域名（zone）并授权。成功后证书保存在 Windows 的 `C:\Users\<你>\.cloudflared\cert.pem` 或 Linux 的 `~/.cloudflared/cert.pem`。
- 浏览器没有自动打开时，把终端显示的 URL 复制到浏览器。Windows 若提示 `error writing cert ... Access is denied`：不要在受限的沙箱终端里运行；换普通 PowerShell 7，确认当前用户对 `.cloudflared` 目录有写权限。
- 这是**交互登录**，需要用户本人完成；Agent 不要索要 Cloudflare 密码或验证码。

创建隧道（名字 `dsh-remote-control` 可改，但后面命令/配置要一致）：`cloudflared tunnel create dsh-remote-control`。输出会给出 Tunnel ID / UUID（形如 `ffa04ad2-1d70-433b-b23b-99972575dfa0`）与凭据 JSON 路径（`...\.cloudflared\<UUID>.json` 或 `~/.cloudflared/<UUID>.json`）。**记下 UUID 和 JSON 路径**，可用 `cloudflared tunnel list` 验证。

### 5.2 给域名创建 DNS 路由

```bash
cloudflared tunnel route dns dsh-remote-control dsh.example.com
```

成功后 Cloudflare DNS 里会出现 CNAME `dsh.example.com -> <UUID>.cfargotunnel.com`（Proxied/橙色云）。提示记录已存在时：去 DNS 面板检查，同一主机名只能有一条；**不要删除属于其它服务的旧 A/CNAME 记录**——主机名已被别的网站占用就换专用子域名（如 `dsh-remote.example.com`）；只有确认旧记录是本次迁移遗留、确实不再使用，并在用户确认后才处理。

### 5.3 写 `config.yml`

> **先不要覆盖已有配置！** 如果这台电脑之前已配置过 Cloudflare Tunnel：先 `cloudflared tunnel list` 看已有隧道（不要删除或复用其它业务的隧道）；查看 `%USERPROFILE%\.cloudflared\config.yml`（Windows）或 `~/.cloudflared/config.yml`（Linux）是否存在、里面是否还有其它 `hostname`/`service`。
>
> 若已有配置且还服务其它主机名：先备份原文件（Windows：`Copy-Item "$env:USERPROFILE\.cloudflared\config.yml" "$env:USERPROFILE\.cloudflared\config.yml.bak"`；Linux：`cp ~/.cloudflared/config.yml ~/.cloudflared/config.yml.bak-$(date +%F-%H%M%S)`）。
> 把本入口写到**单独的配置文件**（如 `%USERPROFILE%\.cloudflared\dsh-remote-config.yml` 或 `~/.cloudflared/dsh-remote-config.yml`），并修改复制后监督脚本里的默认配置路径：Windows 改 ps1 脚本内 `$ConfigPath` 的默认赋值（`param()` 中 `-ConfigPath` 默认为空串，默认值在脚本体内 settings 段，不在 `param()` 默认值里；插件只传 `-ParentPid`，不会传 `-ConfigPath`），Linux 改 sh 的 `CF_CONFIG` 默认值。
> 或者保留原 `ingress` 项，仅追加本入口并确保最后一条仍是 `http_status:404`。

默认位置（示例脚本也默认读这里；仅适用于该文件尚不存在、或只服务本入口的情况）：Windows `%USERPROFILE%\.cloudflared\config.yml`（例如 `C:\Users\你\.cloudflared\config.yml`）；Linux `~/.cloudflared/config.yml`。

内容（YAML 对缩进敏感，路径建议用单引号包住；`<...>` 换成你的）：

```yaml
tunnel: <TUNNEL_UUID>
credentials-file: 'C:\Users\<you>\.cloudflared\<TUNNEL_UUID>.json'

ingress:
  - hostname: dsh.example.com
    service: http://127.0.0.1:18765
  - service: http_status:404
```

Linux 把 `credentials-file` 换成 `'/home/<you>/.cloudflared/<TUNNEL_UUID>.json'`，其余相同。

要点：

- `tunnel:` 填 **UUID**（也可填隧道名，但 UUID 最不会出错）；`credentials-file:` 用上一步生成的 JSON 完整路径。Windows 路径含空格/中文时一定要加引号；YAML 单引号里的反斜杠不需要转义，也可以用正斜杠 `C:/Users/...`。
- `service:` 填**插件实际监听端口**（默认 `18765`，以面板 `effectivePort` 为准）。端口回退不改写 `config.port`；被占用回退时把本项与插件 `port`（请求值）按实际端口对齐，或把插件 `port` 固定为空闲端口后应用。
- 最后的 `- service: http_status:404` 是兜底规则，不能删。
- 改完可先用前台方式手动测试（可选）：`cloudflared tunnel --config "<config.yml 的完整路径>" run`，看到日志出现 `Registered tunnel connection` 即成功；按 `Ctrl+C` 停止，再交给插件管理（不要让两个实例抢同一份配置）。
- 配置文件/凭据不想放默认位置时：复制 `examples/start-cloudflare-tunnel.ps1` / `.sh` 后改脚本默认值——Windows 改 ps1 脚本内 `$ConfigPath` 的默认赋值（在脚本体内 settings 段，`param()` 中默认为空串；插件只传 `-ParentPid`），Linux 改 sh 的 `CF_CONFIG` 默认值（或设环境变量 `DSH_CF_CONFIG`）。

## 6. 第四步：把隧道交给插件托管，并配置入口 URL

### 6.1 复制监督脚本

**Windows**：

```powershell
New-Item -ItemType Directory -Force C:\dsh-remote | Out-Null
Copy-Item "C:\src\dsh-remote-control\examples\start-cloudflare-tunnel.ps1" C:\dsh-remote\start-cloudflare-tunnel.ps1
```

- 脚本默认读取 `%USERPROFILE%\.cloudflared\config.yml`；如果第 5.3 节用了独立配置文件，或 `cloudflared.exe` 装在非常规位置，需改复制后脚本里的默认值（ps1 脚本内 `$ConfigPath` 默认赋值 / `$Cloudflared` 查找候选；sh 的 `CF_CONFIG` / `DSH_CF_CONFIG`、`DSH_CF_CLOUDFLARED`），或确保 `cloudflared` 在 PATH 中。插件只传 `-ParentPid`，不会传 `-ConfigPath`。
- 脚本以 `cloudflared tunnel --no-autoupdate --config "<config>" run` 启动，失败后自动重连；日志写到脚本同目录的 `logs\cf-tunnel.log`、`cf-run-*.out.log` / `.err.log`（即 `C:\dsh-remote\logs\`）。
- 需要 PowerShell 7（`pwsh.exe`）；不要用内置的 Windows PowerShell 5.1。

**Linux**：

```bash
sudo mkdir -p /opt/dsh-remote
sudo cp ~/dsh-remote-control/examples/start-cloudflare-tunnel.sh /opt/dsh-remote/start-cloudflare-tunnel.sh
sudo chmod +x /opt/dsh-remote/start-cloudflare-tunnel.sh
# 重要：脚本由「运行 DSH 的普通用户」启动（不是 root），必须能创建并写入自己的 logs/；
# 把目录交给运行 DSH 的用户（$USER 是当前登录用户；DSH 以别的用户运行则换成那个用户）：
sudo chown -R "$USER:$USER" /opt/dsh-remote
mkdir -p /opt/dsh-remote/logs && touch /opt/dsh-remote/logs/.write-test && rm /opt/dsh-remote/logs/.write-test && echo "logs writable"
```

- 默认读 `~/.cloudflared/config.yml`、从 PATH 找 `cloudflared`；可用 `DSH_CF_CONFIG`、`DSH_CF_CLOUDFLARED` 环境变量或直接改脚本开头的默认值覆盖。**用了单独配置文件时，务必把脚本的 `CF_CONFIG` 默认值（或 `DSH_CF_CONFIG`）指向它。**
- 日志：`/opt/dsh-remote/logs/cf-tunnel-linux.log`、`cf-run-*.out.log`、`cf-run-*.err.log`。若日志目录不存在/为空，先检查目录属主和写权限——否则脚本会每 5 秒重试、cloudflared 实际没有启动。
- 不用 `/opt` 时，可把脚本放到运行 DSH 的用户自己的目录（如 `~/.local/share/dsh-remote/`）；只要该用户对脚本目录和 `logs/` 可写即可。

### 6.2 修改插件配置

按[总览 · 修改配置的标准流程](README.md#41-修改配置的标准流程)操作：`publicBaseUrls`/`publicLabels` 可在面板「高级与部署」填写（保存即时生效），`tunnels` 手改后在面板点「应用更改」（触发内核重启约 1 秒）；升级/回退见 [UPGRADING.md](UPGRADING.md)。本渠道要填的字段如下（**片段，不是整份文件**）。

**Windows**：`%USERPROFILE%\.dsh\remote-control-config.json`（设了 `DSH_HOME` 时用 `$DSH_HOME\remote-control-config.json`）

```json
{
  "config": {
    "publicBaseUrls": ["https://dsh.example.com"],
    "publicLabels": { "dsh.example.com": "Cloudflare Tunnel" },
    "tunnels": [
      {
        "name": "cloudflare",
        "script": "C:\\dsh-remote\\start-cloudflare-tunnel.ps1",
        "pwsh": "C:\\Program Files\\PowerShell\\7\\pwsh.exe"
      }
    ]
  }
}
```

**Linux**：`~/.dsh/remote-control-config.json`（设了 `DSH_HOME` 时用 `$DSH_HOME/remote-control-config.json`）

```json
{
  "config": {
    "publicBaseUrls": ["https://dsh.example.com"],
    "publicLabels": { "dsh.example.com": "Cloudflare Tunnel" },
    "tunnels": [
      { "name": "cloudflare", "script": "/opt/dsh-remote/start-cloudflare-tunnel.sh", "pwsh": "" }
    ]
  }
}
```

本渠道注意点（字段含义见 [CONFIG → 配置说明](CONFIG.md#配置说明)）：

- 这里用 `tunnels` 数组添加**附加隧道**。已经用 `tunnelScript` 配了 VPS 隧道时两者可并存、互不冲突；只配这一条时也可直接用 `tunnelScript` + `tunnelPwsh`。
- `pwsh` 用 `(Get-Command pwsh).Source` 查到的绝对路径；Windows JSON 路径反斜杠双写。
- `publicBaseUrls` 保留其它入口，只追加 `https://dsh.example.com`。

### 6.3 应用并检查

按配置修改方式应用或重启 DSH Desktop / `dsh web`（`publicBaseUrls`/`publicLabels` 面板保存即时生效；`tunnels` 手改点「应用更改」；restart 类自动重启内核约 1 秒，不重启 DSH；controller/旧 relay 或旧内核不可用时只读降级并提示更新插件/重启 DSH，仓库内不会自动重启 DSH），等 10–15 秒（cloudflared 首次连接可能需要几秒）：

1. **设置 → 远程控制**：出现公网入口条目和二维码（示例配置写了 `publicLabels` 时显示「公网入口 · Cloudflare Tunnel」；未配置时按默认规则显示「公网入口 · <主机名>」）。
2. **插件状态接口**：`tunnels` 数组里有一项 `name: "cloudflare"`、`active: true`、`pid` 有效；`addresses` 包含 `https://dsh.example.com`。**`active` 只表示监督脚本进程存在，不代表 cloudflared 已连上 Cloudflare**（见[总览 · active 的权威含义](README.md#24-安装后的自检)）。Token 服务模式（第 8 节）没有 `tunnels` 项和 `active`，直接看 Cloudflare 后台连接器状态。
3. **Cloudflare 后台**：Zero Trust → Networks → Tunnels → 你的隧道显示 **Healthy**；DNS 里 `dsh.example.com` 的 CNAME 指向 `<UUID>.cfargotunnel.com` 且已代理。
4. **日志**：`C:\dsh-remote\logs\cf-tunnel.log` / `cf-run-*.err.log`（或 `/opt/dsh-remote/logs/`）应看到正常注册连接的日志（例如 `Registered tunnel connection`）。Linux 上目录归 root、日志为空但 `active:true` 时见排查表。
5. **公网测试**：`curl -I https://dsh.example.com/` 应返回 200（配对页）而不是 1033/502/404。
6. **WebSocket/实时**：另一台设备的浏览器扫码进入 DSH 后实际打开会话发消息，确认能实时输出（Cloudflare 支持 WebSocket；页面 JS 被优化规则影响时见排查表）。

## 7. 第五步：另一台设备配对

按[总览 · 配对规则](README.md#3-所有入口共用二维码链接与配对规则)操作。本渠道要点：在面板找到对应公网入口（示例配置下显示为「公网入口 · Cloudflare Tunnel」；未配置时为「公网入口 · <主机名>」），点刷新后用系统相机扫码（直接打开 `https://dsh.example.com/` 会提示需一次性配对链接或二维码，属正常）；配对成功后把地址加入书签；每个入口 Cookie 独立，局域网、Tailscale、Cloudflare、VPS 域名分别配对；建议用蜂窝数据验收。

## 8. 备选方案：Zero Trust 面板的 Token 隧道（不随 DSH 启停）

如果不想用命令行 `cloudflared tunnel login` / `config.yml`，可以改用 Cloudflare 控制台图形界面创建隧道。**注意：本仓库示例脚本（`start-cloudflare-tunnel.ps1/.sh`）只支持 `config.yml` + 凭据文件的命名隧道，不支持直接使用面板 token**。使用面板 token 时，让 `cloudflared` 自己作为系统服务/独立进程常驻，插件只负责把 URL 加进 `publicBaseUrls`，不配置 `tunnels`：

1. Cloudflare 后台 → Zero Trust → Networks → Tunnels → **Create a tunnel** → 选 Cloudflare（connector）→ 命名（如 `dsh-remote-control`）。
2. 在连接器安装页面复制它给出的安装命令（Windows 是安装服务，Linux 是 `cloudflared service install <token>` 一类命令；以页面显示为准），按提示安装并启动；或在电脑上手动运行它给出的 `cloudflared tunnel run --token <token>`（不建议长期手动，重启会断）。
3. 在隧道配置里添加 Public hostname：`dsh.example.com` → Service：`http://127.0.0.1:18765`；保存后 Cloudflare 会自动创建 DNS 记录。
4. 只改插件配置的 `publicBaseUrls`（加 `https://dsh.example.com`，需要的话加 `publicLabels`）；**不要**在 `tunnels` 里再启动一份配置驱动的 cloudflared，也不要重复创建同名路由。
5. 保存或点「应用更改」（`publicBaseUrls`/`publicLabels` 面板保存即时生效；无需重启 DSH）；面板出现 Cloudflare 入口二维码；另一台设备的浏览器扫码配对。
6. 验证：Cloudflare 后台看连接器是否 **Healthy**、`curl -I https://dsh.example.com/` 应显示配对页、另一台设备蜂窝扫码后能打开并操作；排查看 Cloudflare 后台和 `cloudflared` 服务日志。区别是：DSH 关闭时 `cloudflared` 服务仍可能在运行，需要单独停它的服务；**没有插件管理的隧道，`tunnel.active` 为 `false` 属正常**，不要用它判断成功/失败。

> 面板 token 等同于隧道凭据，**不要发到聊天/提交到 Git**。不熟悉系统服务时优先用第 5 节的 `config.yml` 方式（示例脚本即按该方式编写）。

## 9. 日常维护

- **电脑必须在线**：`cloudflared` 连接器 + DSH 都要运行；电脑睡眠/关机时链接 1033/超时。
- **DSH 重启**：`tunnels` 脚本随内核重新拉起；Cloudflare 后台连接器显示 Healthy；连续失败看 `cf-run-*.log`。
- **cloudflared 更新**：脚本启动时带 `--no-autoupdate`（避免后台自动替换在运行的 exe）；升级时手动下载新版替换 exe，再重启 DSH。
- **插件端口变了**：端口回退不改写 `config.port`，实际监听看面板 `effectivePort`；把 `config.yml` 的 `service` 指向实际端口并重启 cloudflared；或把插件 `port` 固定为空闲端口后应用（restart 类自动重启内核约 1 秒，无需重启 DSH）；旧隧道脚本只轮询 `config.port` 时按 UPGRADING 更新或固定空闲端口。
- **DNS/证书**：Cloudflare 自动管理边缘证书；改了主机名要重新 `cloudflared tunnel route dns`，并更新 `config.yml` 的 `hostname`、插件的 `publicBaseUrls`（面板保存即时生效，手改后点「应用更改」）并重新配对。
- **退出/关闭入口**：停掉 DSH（插件托管的 cloudflared 一起退出）；或在配置里移除 `tunnels` 项、`publicBaseUrls` 中的域名后点「应用更改」（或重启 DSH）；不再使用时可在 Cloudflare 后台删除本次的 DNS 记录和隧道（`cloudflared tunnel delete <本次隧道名>`，删除前先停下连接器）。**复用已有隧道或主机名时不要删除整个隧道/DNS**，只移除本入口的 ingress/记录。
- **日志**：电脑 `logs\cf-tunnel.log`、`logs\cf-run-*.log`（脚本同目录下的 `logs`；Linux 为 `cf-tunnel-linux.log`）；Cloudflare 后台 Zero Trust → Networks → Tunnels 的连接器状态与日志；插件状态 `tunnels[].active`、`addresses`、`devices`。

## 10. 故障速查（只列本渠道特有）

| 分组 / 现象 | 可能原因 | 怎么查 / 怎么修 |
|---|---|---|
| **连接器** Error 1033（Argo Tunnel error） | 隧道没有运行 / 连接器离线 | 看 Cloudflare 后台隧道是否 Healthy；电脑上 `cloudflared tunnel list`；看 `cf-tunnel.log`/`cf-run-*.err.log`；确认 `tunnels` 配置生效且 `active:true`；启动 DSH 后等几秒 |
| **连接器** Error 502 Bad gateway | 连接器在线，但本机插件端口没响应（DSH 没开、端口不对） | 电脑上 `curl.exe -I http://127.0.0.1:18765/` 应有响应；核对 `config.yml` 的 `service` 端口 = 插件实际 `port`；启动 DSH；面板 token 方式确认 Public hostname 的 Service 端口正确 |
| **连接器** Error 1016 / 404 | 主机名没有接进隧道（ingress/DNS 不匹配），或 `route dns` 没做/做错 zone | 检查 `config.yml` 的 `ingress[0].hostname` 与访问域名一致；DNS 里 CNAME 存在且由 `cloudflared tunnel route dns` 创建；最后一条兜底 `http_status:404` 存在；面板方式检查 Public hostname |
| **连接器** 域名打不开 / NXDOMAIN | 域名 NS 未切到 Cloudflare / 未激活；CNAME 未创建 | 域名后台状态必须 **Active**；`dig NS example.com`、`dig dsh.example.com` 检查；等待生效；确认记录未被删 |
| **账号/域名** Add a site 报 “not a registered domain” | 用了不在 PSL 的免费二级域名，Cloudflare 不接受 | 换一个可注册域名，或改用 [Tailscale Funnel](02-tailscale-funnel.md) / [自建服务器](03-vps-ssh-nginx.md)；不要用非 PSL 免费域名硬试 |
| **账号/域名** `cloudflared tunnel login` 浏览器没弹出/授权后没反应 | 远程终端/无桌面/浏览器未自动打开 | 复制终端里的授权 URL 到浏览器；在电脑本机执行；完成后确认 `cert.pem` 存在；提示写 cert 被拒绝时换普通终端/检查 `.cloudflared` 权限 |
| **配置** YAML 解析错误（`cannot unmarshal !!str ... into config`） | 配置路径/参数带空格没有引号；缩进错误 | 路径用单引号包住；检查 YAML 缩进；手动 `cloudflared tunnel --config "<path>" run` 看完整错误；Windows 用 `-ConfigPath` 时确保参数被正确引用 |
| **配置** 日志 `credentials file ... not found` / `tunnel not found` | `credentials-file` 路径/UUID 写错；`tunnel:` 与 JSON 不匹配 | 重新 `cloudflared tunnel list` 核对 UUID；确认 `.cloudflared/<UUID>.json` 存在；Windows 路径用单引号/正斜杠；重新 `cloudflared tunnel create` 会生成新凭据（旧路由要同步） |
| **托管** 手动测试正常，插件启动后 `active:false` | 脚本路径/pwsh 路径错；脚本找不到 cloudflared 或 config；日志目录不可写 | 看 `tunnels[].active`、`pid`；看 `cf-tunnel.log` 首行错误；确认 JSON 路径/双反斜杠；`pwsh` 绝对路径存在；`cloudflared.exe` 在 PATH 或 Program Files；`config.yml` 在默认位置或改脚本默认值；用 PowerShell 7 运行 |
| **托管** Linux `active: true` 但日志为空/Cloudflare 后台离线 | `/opt/dsh-remote` 归 root，运行 DSH 的用户不能创建 `logs/` 或写日志，cloudflared 未真正启动 | `sudo chown -R "$USER:$USER" /opt/dsh-remote`（换成运行 DSH 的用户，或把脚本放到用户目录）并确认 `logs/` 可写，然后重启 DSH；检查 `cf-tunnel-linux.log` / `cf-run-*.err.log` 是否生成 |
| **运行** `cloudflared` 反复重启/连接断开 | 网络不稳定；QUIC 被防火墙拦；config 错误 | 看 `cf-run-*.err.log`；可尝试 `--protocol http2` 备选（需改脚本/测试后用）；检查代理/VPN/公司网络是否拦截出站连接；确认只有一个连接器使用该配置 |
| **运行** 隧道能连但 Cloudflare 后台看不到 Healthy | 连接器连接到别的账号/token；账号 zone 不匹配 | 确认 `cloudflared tunnel login` 选对了账号/域名；`cloudflared tunnel list` 看隧道；重新 login 或检查凭据文件；面板 token 方式确认 token 属于该隧道 |
| **运行** 连接很慢 | Cloudflare 边缘节点/线路；家庭上行；套餐 | 先换网络测试；第三方链路速度不作保证；重要使用可保留局域网或 Tailscale/VPS 作为备用入口 |
| **运行** 使用 `trycloudflare.com` 临时地址 | quick tunnel 会被限流/每次地址变化 | 不要用于长期；按本手册创建命名隧道并绑定自己的域名 |
| **应用** 403 / 重定向太多次 | 插件版本旧（早期版本的 iOS/WebKit 问题）；SSL 模式/重定向规则异常；缓存 | 升级到最新版并重启 DSH；清除该设备该域名 Cookie 后重扫；Cloudflare SSL/TLS 设为 **Full / Full (strict)**（不要 Flexible）；检查是否有 Page Rules / Redirect Rules / Always Use HTTPS 造成循环；关闭 Rocket Loader/自动压缩测试 |
| **应用** 页面加载但 JS 报错/无法交互 | Rocket Loader / Auto Minify / WAF 干扰；缓存了旧资源 | 针对该 hostname 关闭 Rocket Loader、Auto Minify；创建 WAF/Bot 跳过规则；清除 Cloudflare 缓存；确认 WebSocket 没被拦截 |
| **应用** 上传文件失败（413 / 请求体过大） | 第三方入口请求体上限或插件上限 | 大文件改走局域网/自建 VPS；压缩文件；第三方限额以 Cloudflare 当前规则为准；插件上限见 [CONFIG → 配置说明](CONFIG.md#配置说明) |

通用问题（「这台设备尚未配对」、二维码失效、各入口 Cookie 隔离）见[总览 · 常见问题](README.md#6-常见问题快速版)。

## 11. 安全提醒（Cloudflare 特有）

通用规则（公网只接受一次性 token、不开 `allowPublicAccessCode`、二维码不外传、定期清理已配对设备）统一见[总览 · 安全默认值](README.md#42-安全默认值通用规则)。本渠道特有：

- **无需开放任何入站端口**：只允许电脑**出站**访问 Cloudflare；不要把 18765 或任何本地端口映射到公网。
- Cloudflare 终止 TLS，能接触请求内容（与 Tailscale Funnel 类似）；Cloudflare 账号请开启 2FA。
- 保护好这些文件，**不要提交到 Git、不要发聊天**：`.cloudflared/cert.pem`（账号级证书）、`.cloudflared/<UUID>.json`（隧道凭据）、Zero Trust 面板的 connector token。面板 token 与凭据泄露后别人可以用你的隧道接入；泄露时立刻在 Cloudflare 后台删除/重建隧道或轮换 token。
- 不要给隧道配置其它端口/其它本地服务；`config.yml` 只保留 `dsh.example.com -> http://127.0.0.1:18765` 和兜底 404。
- 想再加一层保护可启用 **Cloudflare Access**（Zero Trust → Access → Applications），但需要额外登录流程；启用前先确认另一台设备的浏览器能完成 Access + DSH 两步配对。不是必须。
- 免费子域名/合租域名可能被原持有人回收或修改 DNS；长期使用建议自己买域名并把 NS 放在自己的 Cloudflare 账号下。

## 12. 给 AI Agent 的执行清单（Cloudflare Tunnel）

前置：读完[总览 · 给 AI Agent 的部署规范](README.md#5-给-ai-agent-的部署规范)。任何 DNS/账号/隧道创建步骤都需要用户授权。

1. 确认用户拥有一个**已托管到 Cloudflare 且 Active** 的域名；让用户提供要用的完整主机名（如 `dsh.example.com`）。不要在公开文档/示例/提交中写入用户的真实域名/IP。若域名还没接入 Cloudflare：先检查它是否承载其它业务（网站/邮箱等），协助用户导出并核对现有 A/AAAA/CNAME/MX/TXT/SRV/CAA 记录、处理 DNSSEC，再切 NS；已有业务且不想迁移时改用专用子域名/新域名。切 NS 前必须得到用户明确同意。
2. 确认电脑已安装 `cloudflared`（`cloudflared --version`）；若没有，按官网安装（Windows `winget install --id Cloudflare.cloudflared -e`，Linux 用官方包）；确保 `cloudflared.exe` 在 PATH 或 `C:\Program Files\cloudflared\`。
3. **需要用户本人完成的交互**：`cloudflared tunnel login` 浏览器授权（让用户执行，或获同意后运行并给出 URL）；不要索要账号密码/验证码/2FA。
4. 先盘点、再创建/复用：`cloudflared tunnel list`；查看现有 `.cloudflared/config.yml` 以及插件配置里已有的 `tunnelScript`/`tunnels`。已有隧道时只有确认它没承载其它服务且用户同意才复用；不要删除或修改无关隧道。`cloudflared tunnel route dns <隧道> <主机名>` 若记录已存在，先核对归属，冲突时优先换专用子域名，不要直接删旧记录；记下 UUID 与 credentials JSON 路径。
5. 写配置（默认路径只在文件不存在或仅服务本入口时使用）：已有 `.cloudflared/config.yml` 且含其它 hostname 时先备份，把本入口写入独立文件（如 `dsh-remote-config.yml`）。
   修改复制后脚本的默认配置路径：Windows 改 ps1 脚本内 `$ConfigPath` 的默认赋值（在脚本体内 settings 段，`param()` 中默认为空串），Linux 改 sh 的 `CF_CONFIG` 默认值或设 `DSH_CF_CONFIG` 环境变量；插件只传 `-ParentPid`。
   或者保留原 `ingress` 项，仅追加本入口并保持最后一条 `http_status:404`。
   从零开始时写 `tunnel: <UUID>`、`credentials-file`、`ingress`（本入口 + `http_status:404`），确认 YAML 缩进/引号，可先手动 `cloudflared tunnel --config <path> run` 验证注册连接后停止。
6. 复制 `examples/start-cloudflare-tunnel.ps1`/`.sh` 到固定路径（Windows `C:\dsh-remote\`、Linux `/opt/dsh-remote/` 并 chown 给运行 DSH 的用户，确认该用户能写 `logs/`）；确认脚本默认配置路径与第 5 步一致。先备份插件配置，合并 `publicBaseUrls`、`publicLabels` 和 `tunnels` 项：已有 `tunnelScript` 时不覆盖，把 Cloudflare 作为新项追加进 `tunnels`；没有其它隧道时可用 `tunnels` 新项，或用 `tunnelScript` + `tunnelPwsh`；Windows JSON 路径双反斜杠，校验 JSON；改完让用户在面板点「应用更改」（手改不自动生效）。
7. 验证：命名隧道（config.yml，插件管理）需 `tunnels[].active: true` **且**日志有 `Registered tunnel connection`、Cloudflare 后台 Healthy、`curl -I https://<主机名>/` 返回 2xx；Token 服务模式没有 `tunnels[].active`（`tunnel.active` 为 `false` 正常），查 Cloudflare 后台 Healthy、DNS/公网 URL、另一台设备的浏览器；`active:true` 但日志为空（尤其 Linux）先查脚本目录/logs 属主与写权限；失败按错误码（1033/502/1016/404）定位，不要反复重建隧道。
8. 另一台设备的浏览器用蜂窝数据下扫面板 Cloudflare 入口二维码；首次在该主机名配对时确认 `devices` 增加；只撤销测试设备；提醒用户每个入口分别配对。
9. 汇报域名、配对方式、维护（电脑在线/DSH/cloudflared）、隧道状态与日志证据、凭据文件位置（不输出内容）、如何关闭/删除本次入口、备份路径；不要在公开场合泄露凭据；没有实际验证不要声称可用。

**回退/卸载**：先备份配置 → 从配置移除本次新增的 `tunnels` 项/`tunnelScript`（原有主隧道恢复原配置/备份）、`publicBaseUrls` 中的域名和 `publicLabels` → 在面板点「应用更改」（或重启 DSH）；删除本次复制/修改的脚本副本（复用了脚本则恢复备份）。Cloudflare 侧只清理**本次部署新建且无其它 ingress 的隧道/主机名**：复用隧道时只移除本入口的 ingress 与对应 DNS（原本不属于你创建的主机名/记录不要删）；删除前确认没有其它服务/记录依赖，并先备份 config.yml 与 Cloudflare DNS 记录；不要删除与本次隧道无关的 Cloudflare 记录或用户其它隧道。
