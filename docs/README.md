# DSH 手机远程控制 · 四种入口部署手册

适用版本：**v3.4.1**（`dsh-plugin-phone-remote`，Rust 内核版）
仓库：<https://github.com/ki11a-Conton/dsh-remote-control>

这份手册写给两类读者：

- **第一次用的用户 / 帮朋友装机的人**：照着一本手册从头做到尾就能用。
- **AI Agent**：让另一个 Agent 帮你部署时，把它指到对应的手册和本文的「给 AI Agent 的部署规范」即可。每本手册末尾都有 Agent 执行清单。

---

## 0. 已经装好插件了？三步开始用

1. 打开 **DSH Desktop → 设置 → 远程控制**（如果看不到这一项：完全退出 DSH 再重开；仍没有就检查是不是装错了目录/没启用，见第 2 节）。
2. 让手机和电脑连**同一个局域网（通常同一个 Wi-Fi；电脑可接网线到同一路由器）**，用手机系统相机扫描面板上 **局域网 · WLAN** 的二维码（扫不了就打开面板上的局域网地址，输入 6 位访问码）。
3. 进入 DSH 后把地址加入手机书签。想出门也能用？继续看 [02 · Tailscale Funnel](02-tailscale-funnel.md)（最省事，不需要服务器）。

> ⚠️ **不要**直接在手机浏览器打开公网入口的 `https://…` 根网址然后疑惑为什么显示“这台手机还没有获得访问权限”。**公网入口必须先扫面板上对应入口的二维码/一次性链接**；而且每个入口都要单独配对一次。局域网入口才可以输访问码。

---

## 1. 先选入口（30 秒）

面板里的入口名称、适合场景和难度如下。**四种入口可以同时启用**，不需要都配。

| 面板里的名字 | 适合谁 | 需要准备什么 | 难度 | 手册 |
|---|---|---|---|---|
| **局域网 · WLAN** | 手机和电脑在**同一个局域网**时用（通常同一个 Wi-Fi；电脑也可有线接同一路由器）；在家最基本的需求 | 什么都不用，装好插件即可 | ★ | [01 · 局域网](01-lan-wifi.md) |
| **外网入口 · Tailscale Funnel** | 人在外面，想用手机连电脑；**不想租服务器、不想买域名** | 一个 Tailscale 账号（免费）；电脑装 Tailscale | ★★ | [02 · Tailscale Funnel](02-tailscale-funnel.md) |
| **外网入口 · Cloudflare Tunnel** | 有自己的域名，且域名 DNS 托管在 Cloudflare；想要固定 HTTPS 地址、不暴露家庭公网 IP | 域名 + Cloudflare 账号（免费套餐即可） | ★★★ | [04 · Cloudflare Tunnel](04-cloudflare-tunnel.md) |
| **外网入口 · 自建服务器** | 有自己的云服务器（VPS）+ 域名，想完全自己控制链路 | VPS + 域名 + 会 SSH + nginx / 证书 | ★★★★ | [03 · 自建 VPS + SSH 反向隧道 + nginx](03-vps-ssh-nginx.md) |

**给大多数人的建议：**

1. **先配「局域网」**——零成本、最快，在家/宿舍一定用得上。
2. 如果出门也要用，再配 **Tailscale Funnel**。它是三个公网方案里最简单、最不需要额外服务器的一个；你朋友说的「那个 t 什么鬼的渠道」就是它（英文 **Tailscale Funnel**，面板显示「外网入口 · Tailscale Funnel」）。
3. **Cloudflare Tunnel** 和 **自建服务器** 是进阶选项：不是不能用，而是需要域名、Cloudflare 账号或 VPS、DNS、证书等额外条件。先读完对应手册再动手。

> 四个入口各自有独立的域名/地址，**同一部手机在每个入口都要单独配对一次**。例如用 `http://192.168.1.50:18765` 配对成功后，换到 `https://xxx.ts.net` 还要再扫一次该入口的二维码。这是浏览器的 Cookie 按域名隔离，不是插件故障。

---

## 2. 所有入口共用：先安装插件

### 2.1 准备

- **Windows**：DSH Desktop（Windows 10/11 x64）；装了 Git 更好（没有 Git 就下载 ZIP）。
- **Linux**：DSH CLI（DSH 0.3.x 需要 Node `^24.22.3 || >=26.13.1`，并安装 `pnpm`）；也支持在 Linux 上跑 DSH 的 web profile。**仅支持 Linux x86_64**（仓库只带 `linux-x64` 预编译内核；ARM 等其它架构需自行编译，未提供成品）。
- **Node.js ≥ 22 与 npm**：安装插件依赖时要执行一次 `npm install --omit=dev`（唯一运行时依赖是 `qrcode`）。先运行 `node -v`、`npm -v` 确认；没有的话装 Node.js 22 LTS（<https://nodejs.org/>）；Linux 的 Node 版本还需满足 DSH 的要求。DSH Desktop 平时运行用自带运行时，但这一次 `npm install` 仍需系统里有 npm。
- **手机**：任意现代手机浏览器（Safari / Chrome）；**不需要**安装任何 App。
- **不需要**安装 Rust：仓库自带预编译内核 `bin/dsh-remote-core.exe`（Windows）与 `bin/dsh-remote-core-linux-x64`（Linux）。
- 如果要配 **自建服务器** 或 **Cloudflare Tunnel** 的 Windows 监督脚本，还需要 **PowerShell 7**（本机验证版本为 7.6.5；脚本只要求 7.x，安装最新 PowerShell 7 即可；没有的话从 <https://aka.ms/powershell> 或 `winget install --id Microsoft.PowerShell -e` 安装）。

> 插件目录安装后**不要移动或删除**：DSH 是通过本地链接引用这个目录的。建议克隆到固定且路径较短的位置，例如 `C:\src\dsh-remote-control` 或 `~/dsh-remote-control`。

### 2.2 Windows（DSH Desktop）

```powershell
# 1) 获取代码（任选一种）
git clone https://github.com/ki11a-Conton/dsh-remote-control.git C:\src\dsh-remote-control

# 没有 git：浏览器打开 GitHub → Code → Download ZIP，解压到 C:\src\dsh-remote-control
# （确保是包含 package.json 的那一层根目录）

# 2) 安装运行时依赖（只需 qrcode 一个）
cd C:\src\dsh-remote-control
npm install --omit=dev
```

把插件装进 DSH（任选其一）：

- **图形界面**：DSH Desktop → 设置 → 插件 → 安装本地包 / 从本地目录安装（不同版本措辞可能不同）→ 选择 `C:\src\dsh-remote-control` 这个**仓库根目录**（不是 `core/`，也不是 `bin/`）。
- **让 DSH Agent 装**：在 DSH 里让 Agent 调用：
  ```text
  plugin_manager install_bundle target=C:\src\dsh-remote-control
  ```
- 如果插件列表里已经有同名 `dsh-plugin-phone-remote`（旧版本或其它来源），**先移除旧的，再安装这一个**，不能同时启用两个版本。
- 安装完成后**完全退出 DSH Desktop 再重新打开**（托盘图标 → 退出，确认进程结束后再启动），让内核和设置面板重新加载。
- 如果从 ZIP 下载，Windows 可能给 `bin\dsh-remote-core.exe` 打上“来自 Internet”的标记导致 SmartScreen 拦截：右键该文件 → 属性 → 勾选“解除锁定”，或在 PowerShell 里 `Unblock-File .\bin\dsh-remote-core.exe`（用 `git clone` 一般不会遇到）。不要关闭杀毒软件。
- 打开 DSH Desktop → **设置 → 远程控制**。能看到绿色运行状态、二维码、访问码和已配对设备，就说明装好了。首次启动会自动生成配置文件与 6 位访问码。

### 2.3 Linux（DSH CLI）

```bash
git clone https://github.com/ki11a-Conton/dsh-remote-control.git ~/dsh-remote-control
cd ~/dsh-remote-control
npm install --omit=dev

# 用 DSH 自带插件命令安装（等价于 Windows 的 plugin_manager install_bundle）
dsh plugin --profile web add ~/dsh-remote-control

# 启动 DSH web（这里只监听回环；局域网入口需要监听私网 IP，见 01 手册）
DSH_HOME="$HOME/.dsh" dsh web --no-open --host 127.0.0.1 --port 3994
```

如果 DSH 已经在运行，装完插件后请**重启** `dsh web`（或重启 DSH Desktop），再打开设置/管理页确认插件加载。Linux 没有桌面设置面板时，用浏览器打开：

- 管理页：`http://127.0.0.1:3994/__remote_control__/admin`
- 或在 DSH 网页端里进入「设置 → 远程控制」

> 如果 `dsh plugin` 报缺少 pnpm / Node 版本不符：按 DSH 的提示安装 `pnpm` 与 DSH 0.3.x 要求的 Node 版本。旧版 DSH 0.2.x 的 web 服务默认端口可能不同（例如 5433），以 `remote-control-url.txt` 或面板实际显示的地址为准。

### 2.4 安装后的自检

在 DSH 面板能看到「远程控制」只是第一步。Agent 可以用状态接口确认内核真的在跑。先找到 DSH 当前的网页端口和状态文件：

- 状态文件：`%USERPROFILE%\.dsh\remote-control-url.txt`（Linux：`$DSH_HOME/remote-control-url.txt`）。
- 如果 `.dsh` 不可写（少数沙箱启动的情况），内核会把运行文件写到**插件目录**的 `.runtime\remote-control-url.txt`。两个位置都看一下。
- 文件里「电脑管理页（仅本机）」那一行包含当前 DSH 端口，例如 `http://127.0.0.1:5433/__remote_control__/admin`。

**Windows PowerShell 示例：**

```powershell
$rf = Join-Path $env:USERPROFILE '.dsh\remote-control-url.txt'
if (-not (Test-Path -LiteralPath $rf)) { $rf = 'C:\src\dsh-remote-control\.runtime\remote-control-url.txt' }
Get-Content -LiteralPath $rf

$m = Select-String -LiteralPath $rf -Pattern 'http://127\.0\.0\.1:(\d+)/__remote_control__/admin' | Select-Object -First 1
$port = $m.Matches[0].Groups[1].Value
Invoke-RestMethod "http://127.0.0.1:$port/__remote_control__/status" | ConvertTo-Json -Depth 8
```

**Linux 示例：**

```bash
grep -oE '127\.0\.0\.1:[0-9]+' ~/.dsh/remote-control-url.txt | head -1
curl -s "http://127.0.0.1:<端口>/__remote_control__/status" | python3 -m json.tool
```

返回的 JSON 至少要看到：

- `"version": "3.4.1"`
- `"running": true`
- `addresses` 里有你期望的入口（局域网 IP，或你配置好的 HTTPS 地址）

如果你用的是**插件管理的隧道**（VPS 的 `tunnelScript` 或 Cloudflare 的 `tunnels` 命名隧道），配好后还应看到 `tunnel.active` / `tunnels[]` 对应项为 `true`。注意：`active` **只表示监督脚本进程在运行，不代表 SSH/cloudflared 已连通**，还要看脚本日志、VPS 上 `18766` 监听或 Cloudflare 后台连接器状态以及公网 URL。**Tailscale Funnel** 和 Cloudflare 的 **Token 服务模式**没有插件管理的隧道，它们的 `tunnel.active` 永远是 `false`，不要用它当作失败依据；这两类看 `tailscale funnel status` / Cloudflare 后台连接器状态 + 公网 URL。

**不要**把完整 `status` 输出发到公开场合：里面有访问码和带一次性 token 的配对链接。

---

## 3. 所有入口共用：二维码、链接与配对规则

新人最容易卡在这里，请先读完这一节。

1. **二维码是「一次性配对链接」**，形如：
   ```
   https://<入口地址>/__remote_control__/pair#t=<43 位 token>
   ```
   token 默认 **30 分钟**内有效，配对成功立即轮换；**用过一次就作废**，不能重复使用。面板上点「刷新」会生成新的令牌，旧二维码/旧链接随即失效。
2. **在手机上正式使用时，不要直接打开光秃秃的入口网址**。公网入口只接受一次性二维码/链接；直接打开根地址会看到：
   > 这台手机还没有获得访问权限。公网入口请使用一次性配对链接或二维码……
   
   这是**正常的配对提示**，不是坏了，也不是被拉黑。请回电脑上面板重新扫码。
3. **优先用系统相机/浏览器扫码**。通过微信/QQ 等聊天软件转发一次性链接时，有的 App 会把 `#t=` 后面整段丢掉，导致链接失效；能用二维码就用二维码。确实要发链接，一定要确认 `#t=` 后面的完整 token 都在，且接收方用手机浏览器打开。
4. **局域网入口**可以扫码自动配对，也可以手动输入面板上的 6 位访问码；**公网入口默认不接受访问码**（`allowPublicAccessCode: false`），只能扫码/一次性链接。
5. 配对成功后，手机浏览器会保存一个设备 Cookie（默认 30 天，活跃使用会滑动续期）。之后直接打开该入口的**首页**（或书签）就行，不需要再扫同一个码。手机切后台、关浏览器再打开，通常都不会掉；如果浏览器清了站点数据，或服务端状态文件被删除，需要重新扫一次。
6. **每个入口/主机名单独配对**：Cookie 按**主机名**隔离（不按端口隔离）。换域名或换 IP 需要重新配对；**仅换端口通常不需要重新配对**（更新书签和防火墙即可，前提是 Cookie 还在且设备未被移除）。不同入口之间不会共享登录态。
7. 一台电脑可以配多台手机；在面板「已配对设备」里可以单独移除某台。移除后那台手机下一次请求就会回到配对页。

---

## 4. 所有入口共用：配置文件与安全

### 4.1 配置文件

- Windows：`%USERPROFILE%\.dsh\remote-control-config.json`
- Linux：`$DSH_HOME/remote-control-config.json`（没设 `DSH_HOME` 时通常是 `~/.dsh/remote-control-config.json`）
- **每个字段的含义、默认值和取值范围只在一份地方维护：[README → 配置说明](../README.md#配置说明)。** 各入口手册只给出该渠道要填的示例值，不重复解释字段。
- 字段都在顶层 `config` 对象里。

**修改配置的标准流程**（各入口手册都引用这里，不再重复）：

1. **完全退出 DSH**（Windows 从托盘退出；Linux 停掉 `dsh web`），避免编辑时被内核写回。
2. **备份**配置文件，例如 `Copy-Item remote-control-config.json remote-control-config.json.bak`。
3. **合并，不要覆盖**：手册里的 JSON 都只是「需要改的片段」，用编辑器把字段合并进现有文件，保留 `accessCode`、`tunnels` 等已有字段。Windows 路径里的反斜杠要写成 `\\`。
4. **校验 JSON**：Windows `Get-Content <文件> -Raw | ConvertFrom-Json`；Linux `python3 -m json.tool <文件>`。
5. **重新启动 DSH**，等几秒再看面板/状态接口是否生效。

- 状态文件 `remote-control-state.json` 保存配对设备和令牌；不要在公开场合分享。删除它所有手机都需要重新配对。若 `.dsh` 对内核不可写，内核会自动改用插件目录下的 `.runtime/remote-control-state.json`，并在下次启动合并两处设备；极少数情况下还可能回退到系统临时目录。**实际使用哪个文件以状态接口的 `statePath` 为准**。
  - **只移除某台手机**：在设置面板的「已配对设备」里点移除，并在确认框中确认（最安全，不需要碰文件）。
  - **重置全部配对**：先完全退出 DSH，再按 `statePath` 删除实际状态文件；如果主目录与插件 `.runtime/` 两处都有状态文件，建议两处都删（或至少删除 `statePath` 指向的那个），重启 DSH 后重新配对。只删主目录文件可能删不到 `.runtime/` 里的设备。
### 4.2 安全默认值

- 公网入口必须走 **HTTPS**（Tailscale Funnel、Cloudflare Tunnel、或你自己 VPS 上的 nginx + 证书）。**不要**把 18765 端口用明文 HTTP 直接端口映射到公网。
- `allowPublicAccessCode` 保持 `false`：公网只接受高熵、一次性的二维码 token。
- 局域网访问码是 6 位数字；**连续输错 5 次会封禁该 IP 10 分钟**。这个限制只针对访问码，不影响一次性二维码链接；不要在公网启用访问码。
- 不要把包含 token 的二维码/链接截图发到群里；面板显示“已配对设备”时注意旁人。
- 不要把 `accessCode`、`remote-control-config.json`、`remote-control-state.json`、Cloudflare 隧道凭据、SSH 私钥提交到 Git 或发给别人。
- 不用的时候可以关闭 DSH，或在配置里设 `"enabled": false`；公网隧道（Tailscale Funnel / Cloudflare / VPS SSH 隧道）也按各手册说明停掉。关闭 DSH 后手机入口会停止，这是预期行为（插件不是系统服务）。

---

## 5. 给 AI Agent 的部署规范

> 当用户让你“帮我装这个插件 / 配远程控制 / 照着手册部署”时，按下面执行。**用户只需要给入口选择和该入口必需的账号信息；其余步骤由你完成并验证。**

### 5.1 开始前

1. 确认用户的**操作系统与 DSH 形态**：Windows DSH Desktop，还是 Linux DSH CLI；查看 DSH 版本。不要假设路径或端口。
2. 让用户从四种入口里选一个（默认先做局域网；外出优先 Tailscale Funnel）。把对应手册读完再动手。
3. 检查是否已经安装过同名插件（`dsh-plugin-phone-remote`）；有旧版先移除，避免双版本同时启用。
4. 修改任何文件之前：
   - 备份 `remote-control-config.json` 到带时间戳的文件；
   - 使用 JSON 合并而不是整份覆盖；
   - 绝不打印、回显或提交 `accessCode`、配对 token、设备 Cookie、私钥、Cloudflare 凭据内容。
5. 需要用户本人交互的步骤（Tailscale 登录、Cloudflare `tunnel login` 浏览器授权、域名注册商改 NS、手机扫码）**必须让用户自己做**，你只给准确链接和等待确认。不要向用户索要密码、私钥或 2FA 验证码。

### 5.2 执行顺序（先局域网，再公网）

1. 安装插件、安装依赖、重启 DSH（Windows 要完全退出 DSH Desktop 后重开）。
2. 验证状态接口：`version`、`running: true`，面板或 `addresses` 出现局域网入口。
3. 让用户刷新二维码，用手机在同一局域网下扫码/输入访问码完成局域网配对；手机首次在这个主机名（IP/域名）配对时，`devices` 数量应增加 1。
4. 如果用户选了公网入口：按对应手册配置 DNS/隧道/脚本/插件字段 → 重启 DSH →
   - 若该入口由**插件管理的隧道**（VPS 的 `tunnelScript`、Cloudflare 的 `tunnels` 命名隧道）：确认 `tunnel.active` / `tunnels[]` 对应项为 `true`，并查看日志确认 SSH/cloudflared 真正建立连接（VPS 上 `127.0.0.1:18766` 有监听、Cloudflare 后台 Healthy）；
   - 若入口是 **Tailscale Funnel** 或 **Cloudflare Token 服务模式**：没有插件管理的隧道（`tunnel.active` 为 `false` 正常），改查 `tailscale funnel status` / Cloudflare 后台连接器状态；
   - 再验证公网 URL 返回配对页 → 让用户用手机**关闭 Wi-Fi 用蜂窝数据**再扫该入口的新二维码 → 手机首次在该主机名配对时 `devices` 应增加。
5. 清理：只撤销你自己为测试而配对的设备，**不要移除用户的真实设备**；不要删除用户原有的 nginx 站点、Cloudflare 记录或隧道。
6. 汇报时给：入口 URL、如何扫码/使用、当前隧道与设备状态、日志位置、备份位置、回退步骤。**没有实际验证就不要说“已经能用”。** 如果被权限、登录、DNS 传播或用户不在场卡住，停在确切的一步，告诉用户还差什么，而不是反复重试或猜。

### 5.3 Agent 自查清单

- [ ] 插件版本/路径正确，已重启 DSH，没有重复插件
- [ ] `config` 是合法 JSON；修改前有备份；保留了原 `accessCode`/`tunnels` 等字段
- [ ] 状态接口 `running: true`，`addresses` 包含目标入口
- [ ] 隧道验收按类型区分：
  - 插件管理的隧道（VPS / Cloudflare `config.yml` 命名隧道）：`active: true`，**且**日志有实际连接/对端监听（VPS `18766`、Cloudflare Healthy），公网 URL 可访问；
  - Tailscale Funnel / Cloudflare Token 服务：`tunnel.active` 为 `false` 属正常，查 `tailscale funnel status` / Cloudflare 后台状态 + 公网 URL；
  - 若由插件管理隧道：Linux 上脚本目录和 `logs/` 对运行 DSH 的用户 **可写**，日志不是空的（见 03/04 手册）
- [ ] 公网 URL 实际能打开配对页（`curl -I` / 浏览器）
- [ ] 用户已在手机蜂窝网络下完成配对；首次在新主机名配对时 `devices` 数量正确（仅换端口不一定会新增）
- [ ] 没有把任何 token / 访问码 / 私钥 / 凭据输出到对话、公开文档或 Git（本机配置文件、备份和必要日志除外）
- [ ] 向用户交代了维护方式、日志/备份路径和回退方法

### 5.4 绝对不要做

- ❌ 把 18765 端口明文暴露到公网，或在路由器上给 18765 做端口转发
- ❌ 打开 `allowPublicAccessCode` 让公网能猜 6 位访问码
- ❌ 使用 Cloudflare 的临时 `trycloudflare.com` quick tunnel 作为长期入口（地址会变、有限流/429）
- ❌ 让两个插件版本同时启用，或删掉用户现有隧道/nginx/防火墙规则
- ❌ 把带有真实域名、IP、token、凭据的示例直接复制进公开文档
- ❌ 在用户没确认前修改路由器、DNS 注册商、云安全组或系统防火墙
- ❌ 编造测试结果；状态接口、URL 返回码或设备列表至少验证到一项真实证据

### 5.5 可直接复制给另一个 Agent 的任务模板

把下面这段发给帮你部署的 Agent（按实际需要删改入口；最常用的是局域网 + Tailscale Funnel）：

```text
请先阅读这几份文档（GitHub 仓库 ki11a-Conton/dsh-remote-control）：
- docs/README.md（四种入口总览、通用安装、给 AI Agent 的部署规范）
- docs/01-lan-wifi.md（局域网）和 docs/02-tailscale-funnel.md（Tailscale Funnel）
然后按其中的「给 AI Agent 的部署规范」和对应手册，帮我在这台电脑上安装并部署
dsh-plugin-phone-remote 的手机远程控制。入口我选：局域网 + Tailscale Funnel。

要求：
1. 先检查我的系统、DSH 形态/版本、是否已有同名插件、配置文件位置，以及是否已有
   nginx / Cloudflare / Tailscale Serve/Funnel 等在用配置；我确认后再动手；
2. 需要交互登录（Tailscale/Cloudflare/SSH/域名）时提醒我本人操作，不要向我要密码、私钥或验证码；
3. 修改配置前备份，合并 JSON 字段而不是覆盖；每改一次记得重启 DSH 并验证；
4. 不要公网开放 18765、不要打开 allowPublicAccessCode、不要把 token/访问码/凭据
   输出到对话、公开文档或 Git（本机配置文件和备份除外）；
5. Tailscale Funnel 没有插件管理的隧道，不要等 tunnel.active=true；
   按手册用 tailscale funnel status + 公网 URL + 手机蜂窝配对来验收；
6. 每一步告诉我你实际验证到了什么（状态接口、URL、设备列表），不要编造成功；
   卡住就停在具体步骤并告诉我缺什么。

我确认后你再开始。完成后告诉我：入口地址、怎么扫码、怎么撤销设备、日志/备份/回退位置。
```

如果只需要局域网，把 Tailscale 那行删掉；如果要自建服务器或 Cloudflare，把对应手册换成 `docs/03-vps-ssh-nginx.md` 或 `docs/04-cloudflare-tunnel.md`，并按该手册的「给 AI Agent 的执行清单」执行。

---

## 6. 常见问题（快速版）

| 现象 | 原因 / 处理 |
|---|---|
| 面板里没有「远程控制」 | 插件没启用、没重启 DSH、装错了目录（装了 `core/` 或 `bin/`），或同时存在旧版本 |
| 手机打开公网网址看到“这台手机还没有获得访问权限” | **正常**。公网入口必须扫面板里该入口的二维码/一次性链接，不能直接开根网址 |
| 扫码后提示“配对链接已失效 / 二维码已失效” | 二维码过期（30 分钟）或已用过（一次性）；刷新面板二维码再扫。不要用旧截图/旧聊天链接 |
| 手机刷新/重开后又要配对 | 每个入口独立 Cookie；确认扫的是同一个入口域名；是否清了浏览器站点数据；看面板设备是否还在。仅改端口不会让 Cookie 失效 |
| 局域网能开，出门打不开 | 局域网地址只在家中可用；出门需要 Tailscale Funnel / Cloudflare / 自建服务器中的一个 |
| 电脑重启后入口变了 / 打不开 | DSH 没启动，或端口/隧道地址变了；看面板和 `remote-control-url.txt`；隧道脚本/VPS 手册有重启说明。Tailscale Funnel 必须用 `--bg` 开启才会在重启后自动恢复 |
| 公网入口 502 / 连不上 | 隧道没起来、DSH 没开、隧道目标端口不是实际插件端口；Tailscale 查 `tailscale funnel status`，Cloudflare 查后台连接器，VPS 查 `tunnel.log` 与 18766 监听；见对应手册排查表 |
| 二维码扫不出来 | 用系统相机或 Safari/Chrome 扫；不要用会二次压缩/裁剪的 App；也可以复制一次性链接到手机浏览器打开（保留完整 `#t=`） |
| 忘记访问码 | 看面板，或读配置文件的 `accessCode`（不要公开）；修改并重启 DSH 可换新码 |
| 想撤销某台手机 | 在面板「已配对设备」里移除该设备（推荐）；只有要清空**全部**配对时才按 `statePath` 删除状态文件，步骤见 [4.1](#41-配置文件) |
| 手机浏览器一直转圈 / 很慢 | 公网链路取决于隧道和所在网络；先测局域网是否正常；Tailscale/Cloudflare/VPS 的速度各不相同 |

更多细节见各入口手册末尾的排查表。

---

## 7. 四本手册

1. [01 · 局域网（同一 Wi-Fi / 同一路由器）——最简单，先配这个](01-lan-wifi.md)
2. [02 · Tailscale Funnel——免服务器的外出入口（“t 什么鬼”就是它）](02-tailscale-funnel.md)
3. [03 · 自建 VPS + SSH 反向隧道 + nginx——完全自控的进阶方案](03-vps-ssh-nginx.md)
4. [04 · Cloudflare Tunnel——有域名时的固定 HTTPS 入口](04-cloudflare-tunnel.md)

其他文档：

- 插件完整功能与配置说明：[README.md](../README.md)
- 示例脚本与 nginx 模板：[examples/](../examples/)
- 问题反馈：<https://github.com/ki11a-Conton/dsh-remote-control/issues>
