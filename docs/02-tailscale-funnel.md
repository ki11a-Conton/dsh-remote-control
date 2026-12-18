# 02 · Tailscale Funnel 部署手册（“t 什么鬼”就是它）

> 面板名称：**外网入口 · Tailscale Funnel**
> 难度：★★ ｜ 成本：免费（需要一个 Tailscale 账号）｜ 耗时：5–15 分钟
> **这是给普通用户推荐的外出入口**：不用租服务器、不用买域名、不用调路由器端口映射。

**先澄清名字：** 你朋友说的「t 什么鬼的渠道」就是 **Tailscale Funnel**。Tailscale 本身是一个虚拟组网（tailnet）工具；Funnel 是它的功能之一，可以把电脑上的一个本地端口（这里是 18765）以固定 HTTPS 地址公开到互联网。手机**不需要**安装 Tailscale App，直接用浏览器访问那个 `https://….ts.net` 地址即可。

---

## 1. 它是怎么工作的

```text
手机浏览器（任意网络，蜂窝/Wi-Fi 都行）
   │ HTTPS
   ▼
https://<机器名>.<你的 tailnet>.ts.net   ← Tailscale Funnel（公网边缘）
   │ 加密隧道（电脑主动外连，无需公网 IP / 端口映射）
   ▼
电脑的 Tailscale 客户端 ──> 127.0.0.1:18765（插件 Rust 内核）──> DSH 网页端
```

- 电脑不需要公网 IP，也不需要在路由器上开端口；只要电脑能上网、Tailscale 在线即可。
- 电脑必须开机、不睡眠，DSH 必须运行；Tailscale 客户端必须在线。
- 手机通过蜂窝数据也可以访问（真正的外网入口）。
- 入口 URL 是公开可达的，但访问 DSH 仍然需要插件的一次性二维码/链接配对；公网默认不接受 6 位访问码。

---

## 2. 准备清单

- [ ] 电脑已安装并运行 **v3.2.1** 插件（见 [总览 · 安装插件](README.md#22-windowsdsh-desktop)）；局域网入口已配好并验证（强烈建议先完成 [01 · 局域网](01-lan-wifi.md)）
- [ ] 一个 Tailscale 账号（可用 Google / Microsoft / GitHub / 邮箱登录；Funnel 的可用性与计费以 Tailscale 控制台提示为准）
- [ ] 电脑安装 Tailscale 并已登录（Windows 官方安装包 / Linux 官方包）；**Funnel 仍处于 beta，需要能运行 `tailscale` CLI**
- [ ] tailnet 已启用 **MagicDNS** 与 **HTTPS 证书**（通常新的 tailnet 默认开启；CLI 首次启用 Funnel 时也会引导）
- [ ] 手机浏览器（无需安装 Tailscale）
- [ ] 不需要域名、VPS、路由器端口转发

---

## 3. 第一步：安装并登录 Tailscale（电脑端）

### Windows（DSH Desktop 所在电脑）

1. 打开 <https://tailscale.com/download/windows> 下载并安装官方 Tailscale 客户端。
2. 安装后从系统托盘打开 Tailscale，点击 **Log in**，在浏览器里完成登录（需要用户本人操作）。
3. 登录成功后确认电脑在线。打开 PowerShell 7 或终端验证：
   ```powershell
   tailscale status
   ```
   如果提示 `tailscale` 不是可识别的命令，用完整路径（默认安装位置）：
   ```powershell
   & "C:\Program Files\Tailscale\tailscale.exe" status
   ```
   也可在开始菜单搜索 “Tailscale” 打开客户端窗口确认已连接。
4. 说明：Tailscale 登录后的电脑会在你的 tailnet 里获得一个机器名（例如 `my-pc`），后面 Funnel URL 会用到它。可在 Tailscale 管理后台 → Machines 里查看/重命名机器。

### Linux（DSH CLI 所在机器）

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up      # 会输出一个登录链接，在浏览器打开并完成登录
tailscale status       # 确认本机在线
```

> `tailscale up` 需要 sudo；登录需要用户本人操作，Agent 不要向用户索要账号密码。

---

## 4. 第二步：启用 Funnel（HTTPS 证书与权限）

Funnel 需要 tailnet 开启 MagicDNS、HTTPS 证书，以及策略里的 `funnel` 节点属性。**最简单的方式是直接运行下一步的 `tailscale funnel 18765`**：

- 首次运行会触发一个网页批准流程（在浏览器打开 Tailscale 的批准页面，点确认）；
- 批准后 Tailscale **自动**为你的 tailnet 签发证书，并写入 `funnel` 策略（默认允许 `autogroup:member`），不需要你手改 ACL。

也可以提前在管理后台配置（可选）：

1. 打开 Tailscale 管理后台：<https://login.tailscale.com/admin>，登录同一个账号。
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

Funnel 默认占用公网 **443**。如果这台机器已经在 443 上运行其它 Serve/Funnel 服务，不要直接覆盖：可以改用 `--https=8443`（或 `10000`）开一个独立入口（此时 URL 会带端口，如 `https://my-pc.your-tailnet.ts.net:8443`，填进 `publicBaseUrls` 时也要带端口；例如命令 `tailscale funnel --bg --https=8443 18765`），或只关闭原有的那一个入口（见第 9 节“关闭本次入口”的命令）。**不要**随手 `tailscale funnel reset`——它会清掉该节点所有 Funnel 配置。

**在运行 DSH 的电脑上**执行（推荐用 `--bg` 后台常驻；本地端口用插件实际监听端口，默认 18765；Linux 加 `sudo`，Windows 用管理员终端）：

```powershell
# Windows
tailscale funnel --bg 18765
# Linux
sudo tailscale funnel --bg 18765
```

> 只想临时试用：去掉 `--bg`（例如 `tailscale funnel 18765`）。这种模式会占用当前终端，关闭终端 / Ctrl+C / 重启电脑或 Tailscale 后就停止，不会保留。正式使用请加 `--bg`。

查看状态与 URL（若用了 8443 等端口，以这里输出的完整 URL 为准）：

```powershell
tailscale funnel status
```

成功时会看到类似：

```text
https://my-pc.your-tailnet.ts.net (Funnel on)
|-- / proxy http://127.0.0.1:18765
```

- 这里的 `https://my-pc.your-tailnet.ts.net` 就是你的公网入口（以命令输出为准，不要自己猜机器名/tailnet）。
- **不加 `--bg`** 时，Funnel 只在前台临时开启：终端关闭、按 Ctrl+C、重启电脑或 Tailscale 后会停止，需要重新运行；**加 `--bg`** 才会常驻，并在重启电脑/Tailscale 后自动恢复（可用 `tailscale funnel status` 确认）。
- Funnel 对公网**只能监听 443、8443、10000 这三个端口**（默认 443，`--https=<port>` 可改）；本地目标端口可以是任意端口，如 18765。默认 URL 不带端口；若用 8443，URL 形如 `https://主机:8443`，配置和手机书签都要带端口。
- 首次启用或证书签发可能需要几十秒到几分钟；公共 DNS 记录最长可能需要约 10 分钟生效；期间访问失败请稍等再试。
- Funnel 带宽有限速；适合聊天/查看，但不适合大文件传输。
- 如果命令提示 `Funnel is not enabled` / `HTTPS is not enabled`，按上一步的批准流程或管理后台启用后重试。
- Windows 若提示权限不足，请用“以管理员身份运行”的终端重试。Tailscale 图形界面里也可能有 Funnel 开关/状态，但建议以 `tailscale funnel status` 输出为准。

> **只有用 `--bg` 开启的 Funnel 才会在重启电脑/Tailscale 后自动恢复**；不加 `--bg` 的会在关闭终端/重启后消失，需要手动重新执行。电脑**锁屏/睡眠/断网，或 DSH 关闭时**，即使 Funnel 配置还在，手机访问也会失败。DSH 本身不是系统服务，需要你登录后运行它。

---

## 6. 第四步：把 Funnel URL 填进插件配置

1. 先**完全退出 DSH Desktop**（Linux 先停掉 `dsh web`），避免编辑时配置被内核写回。
2. 备份并编辑配置文件：
   - Windows：`%USERPROFILE%\.dsh\remote-control-config.json`
   - Linux：`$DSH_HOME/remote-control-config.json`（通常是 `~/.dsh/remote-control-config.json`）
3. 在 `config` 对象里给 `publicBaseUrls` **追加** Funnel URL（保留已有内容；例如保留局域网不需要写进 `publicBaseUrls`，但已有其它公网入口要保留）：

```json
{
  "config": {
    "publicBaseUrls": [
      "https://my-pc.your-tailnet.ts.net"
    ]
  }
}
```

> 上面只展示了需要改的字段片段，**不要用它覆盖整个配置文件**；用文本编辑器/JSON 合并方式把 URL 加到现有 `publicBaseUrls` 数组。`publicLabels` 不需要配：`*.ts.net` 会自动显示为「外网入口 · Tailscale Funnel」。如果 Funnel URL 使用的是自定义域名（一般不会），可自行加 `"publicLabels": {"host": "Tailscale Funnel"}`。

4. 校验 JSON 合法后保存（Windows：`Get-Content ... | ConvertFrom-Json`；Linux：`python3 -m json.tool ...`）。
5. 重新启动 DSH Desktop / `dsh web`，等待几秒。
6. 打开 **设置 → 远程控制**，应出现新条目 **外网入口 · Tailscale Funnel**，带二维码/一次性链接。

> Tailscale Funnel 由 Tailscale 服务自身维护，**不需要**在插件里配置 `tunnelScript`/`tunnels`；因此状态接口里的 `tunnel.active` 对它是 `false`（这是正常的，不代表失败）。验收请看 `tailscale funnel status` 和公网 URL。

---

## 7. 第五步：手机配对（首次需要，换入口也要重扫）

1. 在面板上找到 **外网入口 · Tailscale Funnel**，点一次「刷新」生成最新二维码。
2. 手机**关闭 Wi-Fi、使用蜂窝数据**（这样能证明外网真的可用），用系统相机扫描该二维码。
3. 浏览器打开配对页并自动提交 token，然后跳转到 DSH 网页端。
4. 如果直接打开 `https://my-pc.your-tailnet.ts.net/` 而不是扫码，会看到：
   > 这台手机还没有获得访问权限。公网入口请使用一次性配对链接或二维码……
   
   **这是正常的**。公网入口只接受一次性 token；回到面板扫该入口的二维码即可。
5. 配对成功后：
   - 地址栏变成 `https://my-pc.your-tailnet.ts.net/`（正常 DSH 页面），建议加入书签；
   - 面板的设备列表会多出你的手机；
   - 刷新/切后台后再打开，应保持登录（设备 Cookie 默认 30 天，活跃使用会续期）；
   - 注意：**局域网入口的登录态不会带到 Funnel 域名**，这是两个不同的主机名，需要分别配对。
6. 一次性二维码默认 30 分钟内有效、只能用一次；过期或出现“配对链接已失效”就回面板点刷新重扫。

---

## 8. 第六步：验证

1. **电脑上**：
   ```powershell
   tailscale funnel status        # 应显示 Funnel on，目标为 127.0.0.1:18765
   tailscale status               # 本机在线
   curl.exe -I https://my-pc.your-tailnet.ts.net/    # 应返回 HTTP 200（配对页）
   ```
   Linux 同样可用 `curl -I`。若返回 502，见排查表。
2. **插件状态**：在状态接口的 `addresses` 中应出现该 HTTPS 地址；首次在这个主机名配对后 `devices` 数量增加。`tunnel.active` 为 `false` 是正常的（该入口不由插件管理隧道）。
3. **手机上（蜂窝数据）**：能加载 DSH、打开会话、发消息/看到流式输出；再刷新一次页面，确认不需要重新扫码。
4. 如果你之前用局域网配对过，Funnel 入口应单独出现一条手机设备记录。

---

## 9. 日常维护

- **保持电脑在线且不睡眠**：合盖/休眠/断网/退出 Tailscale 后，手机都会访问失败；远程使用期间把电源计划设为不睡眠，并保持联网。
- **保持 DSH 运行**：插件和 18765 端口随 DSH 启动；关闭 DSH 后 Funnel URL 仍在，但访问会看到 502/无法连接。
- **保持 Tailscale 在线**：Windows 托盘客户端需随登录启动；Linux `systemctl status tailscaled`。
- **保持 Funnel 常驻**：用 `--bg` 开启的 Funnel 在重启电脑/Tailscale 后会自动恢复；如果当初是前台运行（没加 `--bg`），重启后需要手动重新执行。电脑需登录且 Tailscale 在运行。
- **节点密钥过期**：Tailscale 节点密钥默认会过期；如果希望无人值守长期使用，可在 Tailscale 管理后台为该电脑关闭 key expiry（仅在信任这台设备的情况下）。否则过期后需要重新登录，手机会无法访问。
- **机器名变化**：在 Tailscale 后台重命名机器会改变 `*.ts.net` 主机名，需要更新 `publicBaseUrls`、重启 DSH 并重新扫码。不要在配好后随意改名。
- **插件端口变了**（18765 被占用时会自动换端口）：重新执行 `tailscale funnel --bg <新端口>`，否则 Funnel 仍指向旧端口；建议把 `port` 固定为 18765 或给 18765 留出空闲。只换端口不需要重新配对（Cookie 按主机名）。
- **更新插件/DSH**：重启 DSH 后 Funnel 通常不受影响；若地址改变（如改了机器名），按上面步骤更新配置并重新配对。
- **关闭本次入口**：按开启时的参数在末尾加 `off`，例如 `tailscale funnel --https=443 18765 off`（如果开启时带了 `--bg` 或其它 flags，保持 flags 一致；以 `tailscale funnel --help` 为准）；也可以在 Tailscale 控制台关闭该节点 Funnel 权限。`tailscale funnel reset` 会清空该节点**全部** Funnel 配置，只有在确认没有其它 Serve/Funnel 服务并征得用户同意时才用。必要时移除配置里的 URL 并重启 DSH。重新开启后需要重新验证 URL。
- 不需要在插件里配置 `tunnelScript`/`tunnels`：Funnel 由 Tailscale 服务自身维护；状态接口的 `tunnel.active` 一直是 `false` 属正常。

---

## 10. 排查表

| 现象 | 可能原因 | 怎么查 / 怎么修 |
|---|---|---|
| `tailscale: command not found` | 没装、没在 PATH、或只是托盘客户端 | Windows 用完整路径 `& "C:\Program Files\Tailscale\tailscale.exe" funnel 18765`；重开终端；确认官方客户端已安装并登录 |
| `Funnel is not enabled` / 提示去启用 | tailnet 没开 HTTPS 或 Funnel 权限 | 按命令输出的链接在浏览器确认；管理后台开启 HTTPS Certificates 与 Funnel；让 tailnet 管理员处理 |
| 执行命令后，这台电脑上原有的 Tailscale Serve/Funnel 服务打不开了 | 443 上原有配置被新 Funnel 覆盖，或改用了同端口 | 先查 `tailscale funnel status` / `tailscale serve status`；改用 `--https=8443` 或 `10000`（URL 和 `publicBaseUrls` 带端口）；或按原 flags 用 `off` 只关闭旧项。不要用 `reset` 清掉所有配置 |
| 命令成功但 URL 打不开（超时） | 电脑离线/睡眠；Tailscale 断开；节点密钥过期 | 在手机和电脑确认 Tailscale 在线；`tailscale status`；管理后台看机器 Last seen；关闭仅本机可见限制；唤醒电脑 |
| URL 返回 502 / 连接被拒绝 | 本机 18765 没在监听（DSH 没开、插件 `enabled:false`、端口不一致） | 电脑执行 `curl.exe -I http://127.0.0.1:18765/` 看是否有响应；`tailscale funnel status` 看目标端口；启动 DSH/修正端口 |
| URL 返回 404 或空白 | Funnel 指向的端口/服务不对；访问了错误的主机名 | 以 `tailscale funnel status` 输出的完整 URL 为准；确认目标为 `127.0.0.1:18765`；不要在地址后乱加路径 |
| 证书错误 / “无法提供安全连接” | 首次签发未完成；URL 主机名不对 | 等 1–5 分钟重试；确认 `https://` 且主机名正确；检查 Tailscale 后台 HTTPS 证书是否启用；换网络重试 |
| 手机显示“还没有获得访问权限” | 公网入口只接受一次性二维码 | 正常现象；在面板刷新后扫描「Tailscale Funnel」的二维码 |
| 扫码后“二维码已失效” | 二维码过期/用过/截图太旧 | 回面板刷新再扫；不要在聊天里使用旧链接 |
| 手机 Wi-Fi 下能开，蜂窝数据打不开 | 手机 VPN/私有 DNS/运营商拦截；或其实打开的是局域网地址 | 确认地址是 `https://….ts.net` 而不是 `192.168.x.x`；关闭手机 VPN；换一个网络/浏览器测试 |
| 页面能打开但实时内容不动 | 电脑睡眠/网络抖动；Funnel 链路问题；浏览器缓存 | 看 DSH 本机是否实时更新；换网络；升级插件；稍后重试；长期不稳可换 Cloudflare/VPS |
| 重启电脑后 Funnel 打不开 | Tailscale 没自启/没登录；DSH 没启动；Funnel 目标丢失 | 打开 Tailscale 客户端确认在线；运行 `tailscale funnel status`；必要时在电脑上重跑 `tailscale funnel --bg 18765` 并启动 DSH |
| 速度很慢 | Funnel 链路较慢或跨地区；家庭上行带宽有限 | 正常预期；文字对话可用；大文件/重度实时交互可考虑 LAN 或 Cloudflare/VPS |
| `Funnel is not available` / 计划限制 | 当前账号/tailnet 不支持 Funnel | 改用 [Cloudflare Tunnel](04-cloudflare-tunnel.md) 或 [自建服务器](03-vps-ssh-nginx.md)，或找 tailnet 管理员 |
| 面板里没有 Funnel 入口 | `publicBaseUrls` 没填/没保存/没重启 DSH；JSON 格式错 | 检查配置文件、JSON 语法，重启 DSH；看面板/状态接口 |
| 配好局域网后再配 Funnel，手机还用旧登录 | 不同 hostname Cookie 不共享 | 正常；用 Funnel 的二维码再扫一次；之后把 Funnel 书签作为外出入口 |

Tailscale 管理后台：<https://login.tailscale.com/admin>；官方文档：<https://tailscale.com/kb/1223/funnel>（界面/命令以官方当前版本为准）。

---

## 11. 安全提醒

- **Funnel URL 是公网可达的**：任何人知道地址都能打开配对页；不要分享二维码/一次性链接。公网只接受高熵一次性 token（`allowPublicAccessCode` 默认关闭，别打开）。
- Tailscale Funnel 在 Tailscale 边缘终止 TLS；它是你的网络代理，和 Cloudflare 类似，流量会经过服务商。请按你的隐私需求选择。
- 不要在公网暴露 DSH 的其它端口；Funnel 只发布 18765。
- 手机丢失：在 DSH 面板移除设备；必要时改 `accessCode` 并重启 DSH（虽然公网不用访问码，但局域网入口会用到）。
- 在 Tailscale 管理后台启用 2FA，定期清理不用的设备；不用时用带 `off` 的原命令或控制台关闭 Funnel。**不要**直接 `tailscale funnel reset`，除非确认这台机器没有其它 Funnel 服务（reset 会清除全部 Funnel 配置）。
- 不要把 Funnel URL + 二维码截图发群；一次性链接只在 30 分钟内有效，但仍可能被抢先用。

---

## 12. 给 AI Agent 的执行清单（Tailscale Funnel）

前置：读完 [总览 · 给 AI Agent 的部署规范](README.md#5-给-ai-agent-的部署规范)。

1. 确认用户已安装并登录 Tailscale（**登录必须用户本人完成**，不要索要账号/密码）。在改动前先运行 `tailscale funnel status` 和 `tailscale serve status`，检查这台电脑是否已有其它 Serve/Funnel 服务；如有，先和用户确认是复用端口还是用 `--https=8443`（URL 和 `publicBaseUrls` 需带端口），不要覆盖/清除其它服务。
2. 运行 `tailscale status` 确认在线；用 `tailscale funnel --bg 18765` 开启（推荐常驻；Windows 用管理员终端，Linux 加 `sudo`）并读取输出中的 Funnel URL；必要时用 `tailscale funnel status` 取准确主机名和端口。
   - 若命令要求启用 Funnel / HTTPS，把链接或步骤交给用户确认，等用户处理后重试。首次启用会打开网页批准流程，并自动配置证书和策略。
   - 若提示 `Funnel is not enabled on your tailnet` 或当前 tailnet/账号不支持 Funnel，记录原文并建议换 Cloudflare/自建或找管理员；不要反复硬试。
   - 关闭本次入口时用原 flags + `off`，不要未经确认执行 `tailscale funnel reset`（会清空全部 Funnel 配置）。
3. 先备份 `remote-control-config.json`（并且**先完全退出 DSH**），把该 HTTPS origin 合并进 `publicBaseUrls`（保留已有项），校验 JSON，保存。
4. 重启 DSH；等待 5–10 秒；检查状态接口：`version`、`running:true`、`addresses` 中有 Funnel URL；面板出现对应入口。`tunnel.active` 为 `false` 是正常的（没有插件管理的隧道），不要据此判失败。
5. 电脑侧验证：`tailscale funnel status` 显示 Funnel on 且指向 `127.0.0.1:<实际端口>`；`curl -I https://<host>[:端口]/` 能返回配对页（通常 200）；若 502，先查 `tailscale funnel status` 与 `http://127.0.0.1:18765`。
6. 让用户关闭手机 Wi-Fi（用蜂窝），在面板刷新后用系统相机扫「Tailscale Funnel」入口二维码；提醒用户直接打开根网址看到“还没有获得访问权限”是正常的。
7. 验证 `status.devices` 增加（首次在该主机名配对时；如果用户之前已经在该主机名配对过，可能不增加，以手机能打开为准）、手机能打开会话并刷新后仍登录；只撤销你自己的测试设备。
8. 向用户交代：电脑需开机不睡眠、保持 Tailscale 和 DSH 运行、`--bg` 才能重启后自动恢复、节点密钥过期风险、如何用原命令 + `off` 关闭入口、如何更新配置。不要声称成功除非实际验证过。

**完成标准**：手机在**蜂窝数据**下通过 `https://….ts.net` 打开 DSH 并完成操作；刷新后不掉登录；`tailscale funnel status` 正常、公网 URL 可访问。**不要**要求 `tunnel.active: true`（Tailscale Funnel 没有插件管理的隧道）。
