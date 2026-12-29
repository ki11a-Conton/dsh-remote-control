# 02 · Tailscale Funnel 部署手册

> 面板名称：**公网入口 · Tailscale Funnel**
> 难度：★★ ｜ 成本：免费（需要一个 Tailscale 账号）｜ 耗时：5–15 分钟
> **免服务器的公网入口**：不用租服务器、不用买域名、不用调路由器端口映射。

**先澄清名字：** 这里是 **Tailscale Funnel**。Tailscale 本身是虚拟组网（tailnet）工具；Funnel 是它的功能之一，可以把电脑上的一个本地端口（这里是 18765）以固定 HTTPS 地址公开到互联网。另一台设备**不需要**安装 Tailscale App，直接用浏览器访问那个 `https://….ts.net` 地址即可。

---

## 1. 它是怎么工作的

```text
另一台设备的浏览器（任意网络，蜂窝/Wi-Fi 都行）
   │ HTTPS
   ▼
https://<机器名>.<你的 tailnet>.ts.net   ← Tailscale Funnel（公网边缘）
   │ 加密隧道（电脑主动外连，无需公网 IP / 端口映射）
   ▼
电脑的 Tailscale 客户端 ──> 127.0.0.1:18765（插件 Rust 内核）──> DSH 网页端
```

- 电脑不需要公网 IP，也不需要在路由器上开端口；只要电脑能上网、Tailscale 在线即可。
- 电脑必须开机、不睡眠，DSH 必须运行；Tailscale 客户端必须在线。
- 另一台设备通过蜂窝数据也可以访问（真正的公网入口）。
- 入口 URL 是公开可达的，但访问 DSH 仍然需要插件的一次性二维码/链接配对；公网默认不接受访问码。

---

## 2. 准备清单

- [ ] 电脑已安装并运行最新版插件（见[总览 · 安装插件](README.md#2-所有入口共用安装插件)）；局域网入口已配好并验证（强烈建议先完成 [01 · 局域网](01-lan-wifi.md)）
- [ ] 一个 Tailscale 账号（登录方式与 Funnel 可用性以 Tailscale 控制台提示为准）
- [ ] 电脑安装 Tailscale 并已登录（Windows 官方安装包 / Linux 官方包）；**Funnel 需要能运行 `tailscale` CLI**
- [ ] tailnet 已启用 **MagicDNS** 与 **HTTPS 证书**（通常新的 tailnet 默认开启；CLI 首次启用 Funnel 时也会引导）
- [ ] 另一台设备的浏览器（无需安装 Tailscale）
- [ ] 不需要域名、VPS、路由器端口转发

---

## 3. 第一步：安装并登录 Tailscale（电脑端）

### Windows（DSH Desktop 所在电脑）

1. 打开 <https://tailscale.com/download/windows> 下载并安装官方 Tailscale 客户端。
2. 安装后从系统托盘打开 Tailscale，点 **Log in**，在浏览器里完成登录（需要用户本人操作）。
3. 登录成功后确认电脑在线。打开 PowerShell 7 或终端验证 `tailscale status`；提示找不到命令时用完整路径：
   ```powershell
   tailscale status
   & "C:\Program Files\Tailscale\tailscale.exe" status
   ```
   也可在开始菜单搜索 “Tailscale” 打开客户端窗口确认已连接。
4. 登录后的电脑会在你的 tailnet 里获得一个机器名（例如 `my-pc`），后面 Funnel URL 会用到。可在 Tailscale 管理后台 → Machines 里查看/重命名。

### Linux（DSH CLI 所在机器）

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up      # 会输出一个登录链接，在浏览器打开并完成登录
tailscale status       # 确认本机在线
```

> `tailscale up` 需要 sudo；登录需要用户本人操作，Agent 不要索要账号密码。

---

## 4. 第二步：启用 Funnel（HTTPS 证书与权限）

Funnel 需要 tailnet 开启 MagicDNS、HTTPS 证书，以及策略里的 `funnel` 节点属性。直接运行后面的 `tailscale funnel --bg 18765` 时，首次会触发网页批准流程，批准后 Tailscale **自动**为 tailnet 签发证书并写入 `funnel` 策略，不需要手改 ACL。

也可以提前在管理后台配置（可选）：

1. 打开 <https://login.tailscale.com/admin>，登录同一个账号。
2. **DNS → HTTPS Certificates**：启用 HTTPS 证书。
3. **Access controls → Funnel**：展开 Funnel 区块，选择 **Add Funnel to policy**（或手动添加 `nodeAttrs` 中 `attr: ["funnel"]`；只有 Owner/Admin/Network admin 能改策略）。
4. 确保目标电脑节点在线，且策略允许你使用 Funnel。

> 如果你不是 tailnet 管理员，或控制台提示 `Funnel is not enabled on your tailnet`，请找管理员处理或改用其它入口。`tailscale funnel` 需要能运行 Tailscale CLI 的设备；**Windows 请用管理员终端**运行（Linux 用 `sudo`），权限不足时重试。

---

## 5. 第三步：把插件端口发布到 Funnel

**先检查这台电脑是否已有 Tailscale Serve/Funnel 配置**（Linux 的 `funnel status` 前加 `sudo`）：

```powershell
tailscale funnel status
tailscale serve status
```

如果这台机器已经在 Funnel 默认的公网端口上运行其它 Serve/Funnel 服务，不要直接覆盖：可以改用 `--https=<另一个允许的公网端口>` 开一个独立入口（此时 URL 会带端口，如 `https://my-pc.your-tailnet.ts.net:<端口>`，填进 `publicBaseUrls` 时也要带端口；例如 `tailscale funnel --bg --https=<端口> 18765`，可用端口以当前官方规则和 CLI 帮助为准），或只关闭原有的那一个入口（见第 9 节“关闭本次入口”）。**不要**随手 `tailscale funnel reset`——它会清掉该节点所有 Funnel 配置。

**在运行 DSH 的电脑上**执行（用 `--bg` 后台常驻；本地端口用插件实际监听端口，默认 18765；Linux 加 `sudo`，Windows 用管理员终端）：

```powershell
# Windows
tailscale funnel --bg 18765
# Linux
sudo tailscale funnel --bg 18765
```

> 不加 `--bg` 时 Funnel 只在前台临时开启：关闭终端、Ctrl+C、重启 Tailscale 后会消失，不会自动恢复。只适合临时试用；正式使用必须带 `--bg`。

查看状态与 URL（若用了自定义公网端口，以这里输出的完整 URL 为准）：

```powershell
tailscale funnel status
```

成功时会看到类似：

```text
https://my-pc.your-tailnet.ts.net (Funnel on)
|-- / proxy http://127.0.0.1:18765
```

- 这里的 `https://my-pc.your-tailnet.ts.net` 就是你的公网入口（以命令输出为准，不要自己猜机器名/tailnet）。
- 用 `--bg` 开启的 Funnel 会在重启电脑/Tailscale 后自动恢复（可用 `tailscale funnel status` 确认）；**不加 `--bg` 的会在关闭终端/重启后消失**。
- Funnel 可用的公网监听端口受 Tailscale 限制（以当前官方规则和 CLI 帮助为准）；本地目标端口可以是插件实际监听端口。使用非默认公网端口时，URL 会带端口，配置和另一台设备的书签都要带端口。
- 首次启用或证书签发可能需要几十秒到几分钟；公共 DNS 记录可能需要时间生效，期间访问失败请稍等再试（以 Tailscale 当前说明为准）。
- Funnel 的带宽与适用场景受服务商策略限制；大文件传输或重度实时交互请考虑其它入口。
- 如果命令提示 `Funnel is not enabled` / `HTTPS is not enabled`，按上一步的批准流程或管理后台启用后重试。
- Windows 若提示权限不足，请用“以管理员身份运行”的终端重试。Tailscale 图形界面里也可能有 Funnel 开关/状态，但建议以 `tailscale funnel status` 输出为准。
- 电脑**锁屏/睡眠/断网，或 DSH 关闭时**，即使 Funnel 配置还在，另一台设备访问也会失败。DSH 本身不是系统服务，需要你登录后运行它。

---

## 6. 第四步：把 Funnel URL 填进插件配置

按[总览 · 修改配置的标准流程](README.md#41-修改配置的标准流程)操作：可直接在面板「高级与部署」追加 `publicBaseUrls`（保存即时生效）；手改时先备份并合并字段，改完在面板点「应用更改」。本渠道只需要把 Funnel URL **追加**进 `publicBaseUrls`；升级/回退见 [UPGRADING.md](UPGRADING.md)：

```json
{
  "config": {
    "publicBaseUrls": [
      "https://my-pc.your-tailnet.ts.net"
    ]
  }
}
```

- 这是片段，不是整份文件：保留已有的其它公网入口和 `accessCode`、`tunnels` 等字段。
- `publicLabels` 不需要配：`*.ts.net` 会自动显示为「公网入口 · Tailscale Funnel」。
- 字段含义见 [README → 配置说明](../README.md#配置说明)。

保存/应用后在 **设置 → 远程控制** 应出现 **公网入口 · Tailscale Funnel**（`publicBaseUrls` 保存即时生效；手改点「应用更改」）。

> Tailscale Funnel 由 Tailscale 服务自身维护，**不需要**在插件里配置 `tunnelScript`/`tunnels`；Funnel 自身不产生隧道条目，若未配置任何 `tunnelScript`/`tunnels`，状态接口 `tunnel.active` 为 `false` 属正常（不代表失败）；若同时配置了主隧道，`tunnel.active` 反映的是那条主隧道。验收看 `tailscale funnel status`、公网 URL 和手机实测（见[总览 · active 的权威含义](README.md#24-安装后的自检)）。

---

## 7. 第五步：另一台设备配对

1. 在面板上找到 **公网入口 · Tailscale Funnel**，点一次「刷新」生成最新二维码。
2. 另一台设备**关闭 Wi-Fi、使用蜂窝数据**（证明外网真的可用），用其系统相机或浏览器扫描该二维码。
3. 浏览器打开配对页并自动提交 token，然后跳转到 DSH 网页端。
4. 如果直接打开 `https://my-pc.your-tailnet.ts.net/` 而不是扫码，会看到「这台设备尚未配对。公网入口需使用一次性配对链接或二维码。请在电脑上刷新二维码或复制新链接后重试。」——**这是正常的**。公网入口默认只接受一次性 token，回面板扫该入口的二维码即可。
5. 配对成功后地址栏变成 `https://my-pc.your-tailnet.ts.net/`（正常 DSH 页面），建议加入书签；面板设备列表会多出你的设备。刷新/切后台后再打开应保持登录（设备 Cookie 在有效期内活跃使用会续期）。
6. 一次性二维码只能用一次且会过期；过期或提示“配对链接已失效”就回面板刷新重扫。通用规则见[总览 · 配对规则](README.md#3-所有入口共用二维码链接与配对规则)；**局域网入口的登录态不会带到 Funnel 域名**，两个主机名分别配对。

---

## 8. 第六步：验证

1. **电脑上**：
   ```powershell
   tailscale funnel status        # 应显示 Funnel on，目标为 127.0.0.1:18765
   tailscale status               # 本机在线
   curl.exe -I https://my-pc.your-tailnet.ts.net/    # 应返回 HTTP 200（配对页）
   ```
   Linux 同样可用 `curl -I`。若返回 502，见排查表。
2. **插件状态**：状态接口的 `addresses` 中应出现该 HTTPS 地址；首次在这个主机名配对后 `devices` 数量增加。`tunnel.active` 不反映 Funnel 状态（该入口不由插件管理隧道；未配置其它主隧道时为 `false` 属正常）。
3. **另一台设备上（蜂窝数据）**：能加载 DSH、打开会话、发消息/看到流式输出；刷新一次页面，确认不需要重新扫码。
4. 如果之前用局域网配对过，Funnel 入口应单独出现一条该设备的记录。

---

## 9. 日常维护

- **保持电脑唤醒（仅 Windows）**：在「设置 → 远程控制」打开该开关（默认关闭）后，远程控制运行期间电脑不会因闲置睡眠，屏幕照常熄灭；关闭开关或退出后恢复。只保证接电源且未主动合盖或睡眠；合盖、主动睡眠、电池供电、断网或退出 Tailscale 时，另一台设备仍可能访问失败。
- **保持 DSH 运行**：插件和 18765 端口随 DSH 启动；关闭 DSH 后 Funnel URL 仍在，但访问会看到 502/无法连接。
- **保持 Tailscale 在线**：Windows 托盘客户端需随登录启动；Linux `systemctl status tailscaled`。
- **保持 Funnel 常驻**：用 `--bg` 开启的 Funnel 在重启电脑/Tailscale 后会自动恢复；如果当初是前台运行（没加 `--bg`），重启后需要重新执行常驻命令。电脑需登录且 Tailscale 在运行。
- **节点密钥过期**：Tailscale 节点密钥默认会过期；如果希望无人值守长期使用，可在 Tailscale 管理后台为该电脑关闭 key expiry（仅在信任这台设备的情况下）。否则过期后需要重新登录，另一台设备会无法访问。
- **机器名变化**：在 Tailscale 后台重命名机器会改变 `*.ts.net` 主机名，需要更新 `publicBaseUrls`（面板保存即时生效，手改后点「应用更改」）并重新扫码。不要在配好后随意改名。
- **插件端口变了**：端口回退不改写 `config.port`，实际监听看面板 `effectivePort`；若实际端口变化，重新执行 `tailscale funnel --bg <实际端口>`，否则 Funnel 仍指向旧端口；建议给 18765 留出空闲或把 `port` 固定为空闲端口后应用。仅换端口不需要重新配对（Cookie 按主机名）。
- **更新插件/DSH**：重启 DSH 后 Funnel 通常不受影响；若地址改变（如改了机器名），按上面步骤更新配置并重新配对。
- **关闭本次入口**：按开启时的参数在末尾加 `off`，例如 `tailscale funnel --bg --https=443 18765 off`（与开启时的 `--bg` 或其它 flags 保持一致；以 `tailscale funnel --help` 为准）；也可以在 Tailscale 控制台关闭该节点 Funnel 权限。`tailscale funnel reset` 会清空该节点**全部** Funnel 配置，只有在确认没有其它 Serve/Funnel 服务并征得用户同意时才用。必要时移除配置里的 URL 并点「应用更改」（`publicBaseUrls` 保存即时生效）。重新开启后需要重新验证 URL。
- 不需要在插件里配置 `tunnelScript`/`tunnels`：Funnel 由 Tailscale 服务自身维护；`tunnel.active` 不反映 Funnel 状态（未配置其它主隧道时为 `false` 属正常）。

---

## 10. 故障速查（只列 Funnel 特有）

| 现象 | 可能原因 | 怎么查 / 怎么修 |
|---|---|---|
| `tailscale: command not found` | 没装、没在 PATH、或只是托盘客户端 | Windows 用完整路径 `& "C:\Program Files\Tailscale\tailscale.exe" funnel --bg 18765`；重开终端；确认官方客户端已安装并登录 |
| `Funnel is not enabled` / 提示去启用 | tailnet 没开 HTTPS 或 Funnel 权限 | 按命令输出的链接在浏览器确认；管理后台开启 HTTPS Certificates 与 Funnel；让 tailnet 管理员处理 |
| 执行命令后，这台电脑上原有的 Tailscale Serve/Funnel 服务打不开了 | 默认公网端口上的原有配置被新 Funnel 覆盖，或改用了同端口 | 先查 `tailscale funnel status` / `tailscale serve status`；改用其它允许的 `--https=<端口>`（URL 和 `publicBaseUrls` 带端口）；或按原 flags 用 `off` 只关闭旧项。不要用 `reset` 清掉所有配置 |
| 命令成功但 URL 打不开（超时） | 电脑离线/睡眠；Tailscale 断开；节点密钥过期 | 确认 Tailscale 在线；`tailscale status`；管理后台看机器 Last seen；关闭仅本机可见限制；唤醒电脑 |
| URL 返回 502 / 连接被拒绝 | 本机插件端口没在监听（DSH 没开、插件 `enabled:false`、端口不一致） | 电脑执行 `curl.exe -I http://127.0.0.1:<插件端口>/` 看是否有响应；`tailscale funnel status` 看目标端口；启动 DSH/修正端口 |
| URL 返回 404 或空白 | Funnel 指向的端口/服务不对；访问了错误的主机名 | 以 `tailscale funnel status` 输出的完整 URL 为准；确认目标为插件实际监听端口；不要在地址后乱加路径 |
| 证书错误 / “无法提供安全连接” | 首次签发未完成；URL 主机名不对 | 稍等后重试；确认 `https://` 且主机名正确；检查 Tailscale 后台 HTTPS 证书是否启用；换网络重试 |
| 设备 Wi-Fi 下能开，蜂窝数据打不开 | 设备 VPN/私有 DNS/运营商拦截；或其实打开的是局域网地址 | 确认地址是 `https://….ts.net` 而不是 `192.168.x.x`；关闭该设备 VPN；换一个网络/浏览器测试 |
| 页面能打开但实时内容不动 | 电脑睡眠/网络抖动；Funnel 链路问题；浏览器缓存 | 看 DSH 本机是否实时更新；换网络；升级插件；稍后重试；长期不稳可换 Cloudflare/VPS |
| 重启电脑后 Funnel 打不开 | Tailscale 没自启/没登录；DSH 没启动；Funnel 目标丢失；当初没加 `--bg` | 打开 Tailscale 客户端确认在线；`tailscale funnel status`；必要时重跑 `tailscale funnel --bg 18765` 并启动 DSH |
| 速度很慢 | Funnel 链路或跨地区；家庭上行带宽有限 | 文字对话可用；大文件/重度实时交互可考虑 LAN 或 Cloudflare/VPS |
| `Funnel is not available` / 计划限制 | 当前账号/tailnet 不支持 Funnel | 改用 [Cloudflare Tunnel](04-cloudflare-tunnel.md) 或 [自建服务器](03-vps-ssh-nginx.md)，或找 tailnet 管理员 |
| 面板里没有 Funnel 入口 | `publicBaseUrls` 没填或没应用（手改后需点「应用更改」）；JSON 格式错 | 检查配置/面板，修复后应用或点「重新读取」；看面板/状态接口 |
| 公网入口显示「这台设备尚未配对」 | 公网入口默认只接受一次性二维码/链接 | 正常现象；在面板刷新后扫描「Tailscale Funnel」二维码 |
| 配好局域网后再配 Funnel，另一台设备还用旧登录 | 不同 hostname Cookie 不共享 | 正常；用 Funnel 的二维码再扫一次；之后把 Funnel 书签作为外出入口 |

Tailscale 管理后台：<https://login.tailscale.com/admin>；官方文档：<https://tailscale.com/kb/1223/funnel>（界面/命令以官方当前版本为准）。通用问题见[总览 · 常见问题](README.md#6-常见问题快速版)。

---

## 11. 安全提醒（Funnel 特有）

- 通用规则（公网只接受一次性 token、不开 `allowPublicAccessCode`、二维码不外传、设备丢失如何在面板移除设备）统一见[总览 · 安全默认值](README.md#42-安全默认值通用规则)。
- **Funnel URL 是公网可达的**：任何人知道地址都能打开配对页；不要分享二维码/一次性链接。
- Tailscale Funnel 在 Tailscale 边缘终止 TLS，流量会经过服务商；按你的隐私需求选择。
- 不要在公网暴露 DSH 的其它端口；Funnel 只发布 18765。
- 在 Tailscale 管理后台启用 2FA，定期清理不用的设备；不用时用带 `off` 的原命令或控制台关闭 Funnel。**不要**直接 `tailscale funnel reset`，除非确认这台机器没有其它 Funnel 服务（reset 会清除全部 Funnel 配置）。

---

## 12. 给 AI Agent 的执行清单（Tailscale Funnel）

前置：读完[总览 · 给 AI Agent 的部署规范](README.md#5-给-ai-agent-的部署规范)。

1. 确认用户已安装并登录 Tailscale（**登录必须用户本人完成**，不要索要账号/密码）。改动前先运行 `tailscale funnel status` 和 `tailscale serve status`，检查是否已有其它 Serve/Funnel 服务；如有，先和用户确认是复用端口还是用其它允许的 `--https=<端口>`（URL 和 `publicBaseUrls` 需带端口），不要覆盖/清除其它服务。
2. 运行 `tailscale status` 确认在线；用 `tailscale funnel --bg <实际端口>` 开启（默认 18765；端口回退时以面板 `effectivePort` 为准；Windows 用管理员终端，Linux 加 `sudo`）并读取输出中的 Funnel URL；必要时用 `tailscale funnel status` 取准确主机名和端口。
   - 若命令要求启用 Funnel / HTTPS，把链接或步骤交给用户确认，等用户处理后重试。首次启用会打开网页批准流程，并自动配置证书和策略。
   - 若提示 `Funnel is not enabled on your tailnet` 或当前 tailnet/账号不支持 Funnel，记录原文并建议换 Cloudflare/自建或找管理员；不要反复硬试。
   - 关闭本次入口时用原 flags + `off`，不要未经确认执行 `tailscale funnel reset`（会清空全部 Funnel 配置）。
3. 可先在面板「高级与部署」追加 `publicBaseUrls`（保存即时生效）；若手改则备份 `remote-control-config.json`，把该 HTTPS origin 合并进 `publicBaseUrls`（保留已有项），校验 JSON，在面板点「应用更改」。
4. 应用/等待几秒后检查状态接口：`running:true`、`addresses` 中有 Funnel URL；面板出现对应入口。`tunnel.active` 不反映 Funnel 状态（未配置其它主隧道时为 `false` 属正常），不要据此判失败。
5. 电脑侧验证：`tailscale funnel status` 显示 Funnel on 且指向 `127.0.0.1:<实际端口>`；`curl -I https://<host>[:端口]/` 应显示配对页（通常 200）；若 502，先查 `tailscale funnel status` 与 `http://127.0.0.1:<插件端口>/`。
6. 让用户关闭另一台设备的 Wi-Fi（用蜂窝），在面板刷新后用其系统相机扫「Tailscale Funnel」入口二维码；提醒用户直接打开根网址看到「这台设备尚未配对」是正常的。
7. 验证 `status.devices` 增加（首次在该主机名配对时；如果用户之前已经在该主机名配对过，可能不增加，以另一台设备的浏览器能打开为准）、另一台设备的浏览器能打开会话并刷新后仍登录；只撤销你自己的测试设备。
8. 汇报并交代：电脑需开机且未睡眠（Windows 可提示用户在「设置 → 远程控制」打开「保持电脑唤醒」，默认关闭，仅接电源且未主动合盖或睡眠时有效）、保持 Tailscale 和 DSH 运行、`--bg` 才能重启后自动恢复、节点密钥过期风险、如何用原命令 + `off` 关闭入口、如何更新配置。不要声称成功除非实际验证过。

**完成标准**：另一台设备在**蜂窝数据**下通过 `https://….ts.net` 打开 DSH 并完成操作；刷新后不掉登录；`tailscale funnel status` 正常、公网 URL 可访问。**不要**要求 `tunnel.active: true`（Tailscale Funnel 没有插件管理的隧道）。
