# 远程控制 · 部署手册总览

本目录是插件的部署手册。两类读者：

- **第一次用的用户 / 帮朋友装机的人**：按本总览选入口、安装，再跟着对应手册做完。
- **AI Agent**：让另一个 Agent 帮你部署时，把它指到对应手册与本文第 5 节。

全文示例均为占位符（`remote.example.com`、`my-vps`、`203.0.113.10`、`192.168.1.50` 等）；文档不写真实访问码、token、设备 ID、凭据或作者本机环境。

---

## 0. 已经装好插件了？三步开始用

1. 在 DSH 中打开 **设置 → 远程控制**（看不到这一项：完全退出 DSH 再重开；仍没有见第 2 节）。
2. 让另一台设备（手机、平板或另一台电脑）和这台电脑连**同一个局域网（通常同一个 Wi-Fi）**，用其浏览器或系统相机扫面板上局域网入口的二维码（如 **局域网 · WLAN**；也可在这台设备的浏览器打开面板上的局域网地址，输入访问码）。
3. 进入 DSH 后把地址加入书签。要出门也能用，继续看 [02 · Tailscale Funnel](02-tailscale-funnel.md)。

> 公网入口**不能**直接打开 `https://…` 根网址（会显示「这台设备尚未配对」）：**必须先扫面板上对应入口的二维码/一次性链接**。每个入口都要单独配对一次；默认只有局域网和 Tailscale 等非公网入口可以输访问码（`allowPublicAccessCode=true` 时公网入口也可用，风险较高、不建议）。

---

## 1. 先选入口

面板里的入口名称、适合场景与前置条件如下。**四种入口可以同时启用**，不需要都配。

| 面板里的名字 | 适合谁 | 需要准备什么 | 难度 | 手册 |
|---|---|---|---|---|
| **局域网 · WLAN**（示例；实际标签随网卡可能是「局域网 · Wi-Fi」「局域网 · 以太网」等） | 另一台设备和电脑在**同一个局域网**时用；在家最基本的需求 | 什么都不用，装好插件即可 | ★ | [01 · 局域网](01-lan-wifi.md) |
| **公网入口 · Tailscale Funnel** | 人在外面，用另一台设备连电脑；**不想租服务器、不想买域名** | 一个 Tailscale 账号（免费）；电脑装 Tailscale | ★★ | [02 · Tailscale Funnel](02-tailscale-funnel.md) |
| **公网入口 · Cloudflare Tunnel** | 有自己的域名，且 DNS 托管在 Cloudflare；想要固定 HTTPS 地址 | 域名 + Cloudflare 账号（免费套餐即可） | ★★★ | [04 · Cloudflare Tunnel](04-cloudflare-tunnel.md) |
| **公网入口 · 自建服务器** | 有自己的云服务器（VPS）+ 域名，想完全控制链路 | VPS + 域名 + 会 SSH + nginx / 证书 | ★★★★ | [03 · 自建 VPS + SSH 反向隧道 + nginx](03-vps-ssh-nginx.md) |

Cloudflare Tunnel / 自建服务器 两个显示名由示例配置的 `publicLabels` 指定；未配置时自定义域名默认显示「公网入口 · <主机名>」；`*.ts.net`/`*.sslip.io` 有各自默认标签。

一般建议先配局域网，出门再用时选一个公网入口；学生/宿舍等无公网条件的场景可以先试 Tailscale Funnel。四个入口各自有独立的地址，**同一台设备在每个入口都要单独配对一次**（设备 Cookie 按主机名隔离，不是插件故障）；仅换端口通常不需要。

各入口的链路与命令见对应手册；配置字段含义见 [CONFIG → 配置说明](CONFIG.md#配置说明)。

---

## 2. 所有入口共用：安装插件

### 2.1 准备

- **Windows**：DSH Desktop（Windows 10/11 x64）；装了 Git 可直接 clone，没有就下载 ZIP。
- **Linux**：DSH CLI 的 web profile；仅支持 x86_64（glibc ≥ 2.34），ARM 等其它架构需自行构建。DSH 对 Node 的要求以所装 DSH 为准（`dsh web --help` 或官方说明）；Linux 用 `dsh` CLI 运行还需要 `pnpm` 与 DSH 要求的 Node 版本。
- **Node.js ≥ 22 与 npm**：安装插件依赖时执行一次 `npm install --omit=dev`（唯一运行时依赖是 `qrcode`）。先 `node -v`、`npm -v` 确认；DSH Desktop 日常运行用自带运行时，但这一次 `npm install` 需要系统里有 npm。Node 版本需满足所装 DSH 的要求，以 `dsh web --help` 或官方说明为准。
- **另一台设备**：手机、平板或另一台电脑，使用现代浏览器（Safari / Chrome），不需要安装 App。
- **不需要 Rust**：仓库自带预编译内核 `bin/dsh-remote-core.exe`（Windows）与 `bin/dsh-remote-core-linux-x64`（Linux）。
- **PowerShell 7**（仅 Windows 的自建服务器 / Cloudflare Tunnel 监督脚本需要；脚本要求 `#requires -Version 7.0`）：从 <https://aka.ms/powershell> 或 `winget install --id Microsoft.PowerShell -e` 安装。
- **插件目录**：安装后不要移动或删除（DSH 以本地链接引用它）。建议放在固定且路径较短的位置，例如 `C:\src\dsh-remote-control` 或 `~/dsh-remote-control`。

### 2.2 Windows（DSH Desktop）

```powershell
# 1) 获取代码（任选一种）
git clone https://github.com/ki11a-Conton/dsh-remote-control.git C:\src\dsh-remote-control
# 没有 git：浏览器打开 GitHub → Code → Download ZIP，解压到 C:\src\dsh-remote-control
# 确保是包含 package.json 的那一层根目录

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

注意：

- 如果插件列表里已有同名 `dsh-remote-control`（旧版本或其它来源），**先移除旧的，再安装这一个**，不能同时启用。
- 安装完成后**完全退出 DSH Desktop 再重新打开**（托盘图标 → 退出，确认进程结束后再启动）。
- 若从 ZIP 下载，Windows 可能给 `bin\dsh-remote-core.exe` 打上“来自 Internet”的标记，导致 SmartScreen 拦截：右键该文件 → 属性 → 勾选“解除锁定”，或 `Unblock-File .\bin\dsh-remote-core.exe`（`git clone` 一般不会遇到）。不要关闭杀毒软件。
- 打开 DSH Desktop → **设置 → 远程控制**。能看到绿色运行状态、二维码、访问码和已配对设备，就说明装好了。首次启动会自动生成配置文件与随机访问码。

### 2.3 Linux（DSH CLI）

```bash
git clone https://github.com/ki11a-Conton/dsh-remote-control.git ~/dsh-remote-control
cd ~/dsh-remote-control
npm install --omit=dev

# 用 DSH 自带插件命令安装（等价于 Windows 的 plugin_manager install_bundle）
dsh plugin --profile web add ~/dsh-remote-control

# 启动 DSH web（这里只监听回环；局域网入口由插件自己监听私网地址，见 01 手册）
DSH_HOME="$HOME/.dsh" dsh web --no-open --host 127.0.0.1 --port 3994   # 3994 可换成任意空闲端口
```

如果 DSH 已经在运行，装完插件后请**重启** `dsh web`（或重启 DSH Desktop），再打开设置/管理页确认插件加载。Linux 没有桌面设置面板时，用浏览器打开 `http://127.0.0.1:<端口>/__remote_control__/admin`，或在 DSH 网页端进入「设置 → 远程控制」。

> `dsh plugin` 报缺少 pnpm / Node 版本不符时，按 DSH 的提示补齐。DSH web 的实际端口以 `remote-control-url.txt` 或面板显示的地址为准。

### 2.4 安装后的自检

在 DSH 面板能看到「远程控制」只是第一步。Agent 可以用状态接口确认内核真的在跑。先找到 DSH 当前的网页端口和状态文件：

- 状态文件：默认是用户主目录下的 `.dsh\remote-control-url.txt`（Windows：`%USERPROFILE%\.dsh\remote-control-url.txt`；Linux：`~/.dsh/remote-control-url.txt`）；设置了 `DSH_HOME` 时两个平台都以 `$DSH_HOME/remote-control-url.txt` 为准。
- 如果 `$DSH_HOME` 不可写（少数沙箱启动的情况），内核会把运行文件写到**插件目录**的 `.runtime\remote-control-url.txt`。两个位置都看一下。
- 文件里「电脑管理页（仅本机）」那一行包含当前 DSH 端口，形如 `http://127.0.0.1:<DSH 端口>/__remote_control__/admin`。

**Windows PowerShell 示例**（把 `$repo` 换成你的实际仓库路径）：

```powershell
$repo = 'C:\src\dsh-remote-control'
$dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$rf = Join-Path $dshHome 'remote-control-url.txt'
if (-not (Test-Path -LiteralPath $rf)) { $rf = Join-Path $repo '.runtime\remote-control-url.txt' }
Get-Content -LiteralPath $rf

$m = Select-String -LiteralPath $rf -Pattern 'http://127\.0\.0\.1:(\d+)/__remote_control__/admin' | Select-Object -First 1
$port = $m.Matches[0].Groups[1].Value
Invoke-RestMethod "http://127.0.0.1:$port/__remote_control__/status" | ConvertTo-Json -Depth 8
```

**Linux 示例**：

```bash
rf="${DSH_HOME:-$HOME/.dsh}/remote-control-url.txt"
[ -f "$rf" ] || rf="$HOME/dsh-remote-control/.runtime/remote-control-url.txt"
port=$(grep -oE '127\.0\.0\.1:[0-9]+/__remote_control__/admin' "$rf" | head -1 | cut -d: -f2 | cut -d/ -f1)
curl -s "http://127.0.0.1:$port/__remote_control__/status" | python3 -m json.tool
```

返回的 JSON 至少要看到：

- `"running": true`（`version` 为当前安装的版本）
- `addresses` 里有你期望的入口（局域网 IP，或你配置好的 HTTPS 地址）

**接口不可达 vs 未监听**：核心进程未启动或不可达时，`/status` 与 `/doctor` 返回 HTTP 503，响应 `error` 为 `rust-core-unavailable`；核心存活但未监听（`enabled: false`、端口绑定失败或安全模式）时 `/status` 返回 `running: false`，`/doctor` 只报 `remote.stopped`。

**`active` 的权威含义**：`tunnel.active` / `tunnels[].active` **只表示监督脚本进程存活，不代表 SSH/cloudflared 已连通**，也不适用于不由插件管理的入口。判断方式：

| 入口 | 是否由插件管理 | 看什么 |
|---|---|---|
| 局域网 | — | `running: true`、`addresses` 含局域网 IP、另一台设备的浏览器实测 |
| 自建 VPS（`tunnelScript` 或 `tunnels` 项） | 是 | `active: true` **且**脚本日志有连接记录、VPS 上 `18766` 回环监听、公网 URL 可访问 |
| Cloudflare 命名隧道（`tunnels` 项 + `config.yml`） | 是 | 对应项 `active: true` **且**日志有 `Registered tunnel connection`、Cloudflare 后台 Healthy、公网 URL |
| Tailscale Funnel | 否 | Funnel 自身不产生隧道条目；未配置任何 `tunnelScript`/`tunnels` 时 `tunnel.active` 为 `false` 属正常（配了其它主隧道时它反映那条主隧道）。看 `tailscale funnel status`、公网 URL、另一台设备的浏览器实测 |
| Cloudflare Token 服务模式 | 否 | 不在 `tunnels` 中；看 Cloudflare 后台连接器状态、公网 URL、另一台设备的浏览器实测 |

**不要**把完整 `status` 输出发到公开场合：里面有访问码和带一次性 token 的配对链接。

**连接不通时**：在设置面板点「运行诊断」打开「诊断」弹窗，按「全部通过 / 需注意 / 未通过 / 可选 / 未识别」分级展示 DSH 网页服务、局域网、配对、公网隧道、每个公网入口与保持唤醒的检查结果。公网入口按入口配置的 http/https 对公网入口 origin 发起实际探测（公网强烈建议 HTTPS）；未设置公网入口或尚未配对设备记为「可选」，不计需注意；核心存活但未监听（`running: false`）时只报 `remote.stopped` 并跳过其余检查；核心进程未启动或不可达时接口返回 503 `rust-core-unavailable`。本机可直接访问；远程只有面板开关打开的设备经内核白名单可用，也可在本机访问 `http://127.0.0.1:<DSH 端口>/__remote_control__/doctor`。

**保持电脑唤醒是否生效？** 面板里的开关只代表已开启；`status.keepAwake.active: true` 只表示内核已经申请到电源请求，不能证明系统当前没有撤销它。真正的确认方式是 Windows 管理员终端执行 `powercfg /requests`：打开后应在 `SYSTEM`（以及 `执行`）下看到 `dsh-remote-core.exe`，并带有「DSH Remote Control: keeping this computer awake…」；关闭开关或退出 DSH 后该行消失。`DISPLAY` 下为「无」是正常的——插件有意不申请保持屏幕常亮，屏幕仍按系统设置熄灭。电池供电、主动睡眠或合盖后，请求可能被系统撤销，需要关一下再开（或重启 DSH）重新生效。

---

## 3. 所有入口共用：二维码、链接与配对规则

1. **二维码就是「一次性配对链接」**，形如 `https://<入口地址>/__remote_control__/pair#t=<token>`。token 仅在有效期内一次性使用（默认有效期见 [CONFIG · 契约常量](CONFIG.md#契约常量)），配对成功立即轮换；**用过一次就作废**。面板上点「刷新」会生成新 token，旧二维码/旧链接随即失效。
2. **不要直接打开光秃秃的公网入口网址**：公网入口默认只接受一次性二维码/链接，直接打开根地址会显示「这台设备尚未配对」，这是正常的配对提示。回电脑面板刷新该入口二维码再扫。
3. **优先用系统相机或浏览器扫码**。通过微信/QQ 等聊天软件转发一次性链接时，有的 App 会丢掉 `#t=` 后面整段导致失效；确实要发链接，必须确认 `#t=` 后的 token 完整，且接收方用另一台设备的浏览器打开。
4. **局域网和 Tailscale 入口**可以扫码自动配对，访问码登录启用时也可以手动输入面板上的访问码；**公网入口默认不接受访问码**（`allowPublicAccessCode: false`），只能扫码/一次性链接。
5. 配对成功后，另一台设备的浏览器保存设备 Cookie（有效期内活跃使用会滑动续期，默认值见 [CONFIG · 契约常量](CONFIG.md#契约常量)）。之后直接打开该入口的首页或书签即可，不需要再扫同一个码；浏览器清站点数据或状态文件被删后需要重新配对。
6. **每个入口/主机名单独配对**：Cookie 按主机名隔离，不按端口隔离。换域名或换 IP 需要重新配对；**仅换端口通常不需要**（前提是 Cookie 还在且设备未被移除）。
7. 一台电脑可以配多台设备；在面板「已配对设备」里点「移除」并在确认框中确认，该设备下一次请求即被拒绝，需要重新配对。服务端只保存设备 secret 的哈希，不需要改访问码。

---

## 4. 所有入口共用：配置、安全与反代要求

### 4.1 修改配置的标准流程

配置字段、默认值、生效分类（即时 / 需重启）与契约常量见 [CONFIG · 配置说明](CONFIG.md#配置说明)；面板与手改编辑同一份生效文件（以状态 `configPath` 为准；`$DSH_HOME` 对内核只读且插件目录可写时，是首次从 home 有效配置复制出的 `.runtime/remote-control-config.json` 副本）。

- **面板**：`keepAwake` 与 live 字段保存即时生效，不重启、不断连；面板可保存的 restart 字段（`lanAccess` 对应 `bind`、`port`）保存后自动应用：按需重启内核约 1 秒，不重启 DSH；远程连接与隧道短暂中断，已配对设备无需重配（切换「局域网访问」前确认框会告知远程服务重启、连接短暂中断；关闭后已配对局域网设备会断开，但配对保留，重新开启后无需重配）。
- **`allowPublicAccessCode`**：面板/API 只读；手改文件后点「应用更改」即时生效，不重启。
- **`enabled`、`upstream` 与隧道参数**（`tunnelScript`/`tunnelPwsh`/`tunnels`）：面板/API 只读；手改后点「应用更改」触发内核重启。各字段的生效方式以 [CONFIG · 配置说明](CONFIG.md#配置说明) 为准。
- 应用失败时：`rolledBack=true` 显示「未能应用更改：…。已恢复原配置，未生效。」；`rolledBack=false` 显示「应用失败，自动恢复也未完成：…。远程服务当前不可用；配置文件可能仍是未生效的新版本（被拒绝的副本已保留）。」并按面板提示点「重试恢复」或「运行诊断」，状态中显示可复制的 `configPath`/`rejectedPath`。
- 影响类改动应用前先确认：改 `lanAccess`/`port`/`enabled`、`allowPublicAccessCode`→true、调小 `deviceMaxAgeDays`、`accessCodeEnabled`→false；`deviceMaxAgeDays` 调小后超龄设备只在下一次内核启动时清理（本次保存若触发内核重启则立即移除），需重新配对。
- **手改文件**：先备份；改完在面板点「应用更改」（不自动重启），确认影响类提示；合并 JSON 而不是整份覆盖，未知字段保留；读取兼容旧别名，写回时迁移为规范字段；不要把 `upstream` 的自动探测值写回文件。
- **备份与恢复**：面板保存自动生成同目录 `.bak-<YYYYMMDD-HHMMSS>`（保留最近 5 份）。应用失败时被拒内容另存同目录 `.rejected-<YYYYMMDD-HHMMSS>.json`；仅存在可信回滚缓存（`in-sync` 且修订与字节哈希吻合）时自动恢复上次成功配置，无缓存或缓存校验不过时不改盘并保留拒绝副本。手动恢复先完全退出 DSH，再替换配置文件并重启；备份含访问码，勿外传。
- **BOM/无效/只读**：带 BOM 可直接读取（保存写无 BOM + 备份）。
  - 整份无效时不覆盖原文件，进入仅本机安全模式：不监听、不写配置/状态文件、不生成访问码；损坏原文另存为原样参考副本（不参与启动，副本路径只记内核 stderr 日志），错误给出行列与配置文件路径（`configPath`）。
  - 修正文件后先点「重新读取」，若处于安全模式再点主按钮「重启并恢复」（仅重新读取不会重启恢复）。
  - 若 `$DSH_HOME` 对内核只读但写回退目录可用，首次启动会把有效 home 配置原样复制到 `.runtime/remote-control-config.json` 并改用该可写副本（home 无效配置不复制）。
  - 只有生效配置仍只读时写控件才禁用并显示原因，此时 `keepAwake` 仍走可写回退。
- **端口回退**：`config.port` 不会被改写；实际监听端口看面板/状态 `effectivePort`（`requestedPort`/`portFallback`），地址/二维码/诊断与外部防火墙、隧道、`config.yml` 都要指向实际端口；示例隧道脚本优先读 `DSH_REMOTE_EFFECTIVE_PORT`/`DSH_REMOTE_CONFIG_PATH`，旧脚本需更新或固定空闲端口。
- **访问码无可用入口**：默认仅局域网和 Tailscale 等非公网入口可输访问码；没有已应用的局域网入口且未允许公网用码时，访问码暂时没有可用入口（开「局域网访问」或用二维码）；`allowPublicAccessCode=true` 时公网也可用（风险较高，不建议）。
- **旧内核/旧 relay**：编辑区隐藏并提示更新插件/重启 DSH；旧功能不受影响。
- 升级/回退/备份恢复/Agent 升级清单见 [docs/UPGRADING.md](UPGRADING.md)；状态文件与 `.runtime/` 回退见 [CONFIG · 状态与生成文件](CONFIG.md#状态与生成文件)，重置步骤见 [CONFIG · 重置](CONFIG.md#重置)。

### 4.2 安全默认值（通用规则）

- 公网入口必须走 **HTTPS**（Tailscale Funnel、Cloudflare Tunnel，或你自己 VPS 上的 nginx + 证书）。**不要**把 18765 端口用明文 HTTP 直接端口映射到公网。
- `allowPublicAccessCode` 保持 `false`：公网只接受高熵、一次性的二维码 token。
- 默认访问码只用于局域网和 Tailscale 等非公网入口（`allowPublicAccessCode=true` 为例外，不建议）；同一 IP 连续输错达到上限会被临时锁定（阈值见 [CONFIG · 契约常量](CONFIG.md#契约常量)），不影响一次性二维码链接。
- **不要转发**含 token 的二维码/链接截图；不要把完整 `status` 输出、`remote-control-state.json`、`remote-control-url.txt` 发到公开场合。
- **不要公开或提交** `accessCode`、`remote-control-config.json`、设备 Cookie、SSH 私钥、Cloudflare 凭据/连接器 token、任何验证码或 2FA 码。
- 不用时关闭 DSH，或把配置里 `"enabled": false` 后点「应用更改」；已配置的公网隧道也按各手册停掉（插件不是系统服务）。
- 另一台设备的能力 = 这台电脑网页端的能力（读会话、发消息、审批、终端等）；「面板」开关只决定它能否打开同一块管理面板（更换访问码、修改配置），不改变这些能力。
- 面板**不是安全边界**：能操作这台电脑的人（改本机文件，或已配对会话本身能跑命令）都能给自己打开面板；白名单外一律 404 只是为了不暴露接口是否存在，不是更强的隔离。本机始终有面板，不会因为收回远程设备的开关而锁死；只配对自己的设备，设备丢失时在面板移除该设备。

### 4.3 通用反向代理要求（所有公网入口）

把任意 HTTPS 反代/隧道接到插件监听端口（默认 `127.0.0.1:18765`）时：

- 公网必须 HTTPS 终止；不要把 18765 明文暴露到公网。
- 支持 WebSocket 升级（`Upgrade`/`Connection`）与流式响应（SSE）：关闭响应缓冲、放宽读超时（nginx 参考 [examples/nginx-dsh-remote.conf](../examples/nginx-dsh-remote.conf)）。
- 保留原始 `Host` 头并附带 `X-Forwarded-For`；Cloudflare 会自动带上 `CF-Connecting-IP`，插件同样识别为公网请求。
- 把最终的公网 origin 写入 `publicBaseUrls`，插件据此识别公网入口并默认禁用访问码。
- 不支持 `/subpath` 子路径部署（管理页与配对路径按根路径设计），请用独立子域名。
- 第三方入口有各自的请求体/带宽/端口限制，以服务商当前官方规则为准。

---

## 5. 给 AI Agent 的部署规范

> 当用户让你“帮我装这个插件 / 配远程控制 / 照着手册部署”时，按下面执行。**用户只需要给入口选择和该入口必需的账号信息；其余步骤由你完成并验证。**

### 5.1 开始前与红线

1. 确认用户的**操作系统与 DSH 形态**（Windows DSH Desktop 还是 Linux DSH CLI）、DSH 版本与已装插件；不要假设路径或端口；查看是否已有 `nginx` / Cloudflare / Tailscale Serve/Funnel 等在用配置。
2. 让用户选入口（默认先做局域网；外出可选 Tailscale Funnel），把对应手册读完再动手。**任何修改路由器、DNS 注册商、云安全组、系统防火墙或删除/覆盖服务器配置的操作前，必须先得到用户明确确认。**
3. 需要用户本人交互的步骤（Tailscale 登录、Cloudflare `tunnel login` 浏览器授权、域名注册商改 NS、另一台设备扫码/输码、SSH 密码/密钥设置）**必须让用户自己做**；你只给准确链接和等待确认，不索要密码、私钥、token 或 2FA 验证码。
4. 修改配置前备份，使用 JSON 合并而不是整份覆盖；手改后在面板点「应用更改」并实际验证：restart 类自动重启内核约 1 秒，无需重启 DSH；controller/旧 relay 或旧内核不可用时只读降级并提示更新插件/重启 DSH，仓库内不会自动重启 DSH；未知字段保留，旧别名读取兼容、写回迁移为规范字段；不写回 upstream 自动探测值。
5. 绝不打印、回显或提交 `accessCode`、配对 token、设备 Cookie、私钥、Cloudflare 凭据；不要在公开文档/示例/提交中写入用户的真实域名/IP。
6. 升级已有安装：先读 [docs/UPGRADING.md](UPGRADING.md) 并备份；手改文件后让用户在面板点「应用更改」（不要假设自动生效）；未知字段保留，旧别名读取兼容、写回迁移为规范字段；不要把 `upstream` 的自动探测值写回文件。

### 5.2 执行顺序

1. 安装插件与依赖，完全重启 DSH（Windows 要完全退出 Desktop 后重开）。
2. 按 2.4 自检：`running: true`、`addresses` 含目标入口；首次启动会生成配置与访问码。
3. 若为插件管理的隧道（`tunnelScript` / `tunnels`）：`active: true` **且**日志有实际连接记录、对端可验证（VPS `18766` 回环监听、Cloudflare Healthy）。若为 Tailscale Funnel 或 Cloudflare Token 服务：它们不由插件管理，`tunnel.active` 不反映其状态（未配其它主隧道时为 `false` 属正常），改查 `tailscale funnel status` / Cloudflare 后台状态。
4. 让用户刷新二维码，用另一台设备实际配对（公网用蜂窝数据验证）；首次在该主机名配对时 `devices` 数量应增加。只撤销你自己为测试配对的设备，**不要移除用户的真实设备**。
5. **没有实际验证就不要说“已经能用”**：至少给出状态接口、URL 返回码/配对页、设备列表中的真实证据。若被权限、登录、DNS 传播或用户不在场卡住，停在确切一步说明还差什么，不要反复重试或猜测。
6. 汇报：入口 URL、如何扫码/使用、当前隧道与设备状态、日志位置、备份位置、回退步骤。
7. 升级已有安装：先读 [docs/UPGRADING.md](UPGRADING.md) 并备份配置；查看 `status` 的 `configState`/`parseError`；手改后让用户在面板点「应用更改」（不自动重启），再验证状态与访问。

安全红线（做任何一步都要遵守）：

- 把 18765 明文暴露到公网，或在路由器上给 18765 做端口转发。
- 打开 `allowPublicAccessCode` 让公网能猜访问码。
- 使用 Cloudflare 临时 `trycloudflare.com` quick tunnel 作为长期入口（地址会变、有限流）。
- 让两个插件版本同时启用，或删掉用户现有隧道/nginx/防火墙规则。
- 把真实域名、IP、token、凭据写进公开文档；把凭据输出到对话或 Git。
- 在没有真实证据时声称成功。

### 5.3 可复制给另一个 Agent 的任务模板

把下面这段发给帮你部署的 Agent（按实际需要删改入口；最常用的是局域网 + Tailscale Funnel）：

```text
请先阅读这几份文档（GitHub 仓库 ki11a-Conton/dsh-remote-control）：
- docs/README.md（部署总览、通用安装、给 AI Agent 的部署规范）
- docs/01-lan-wifi.md（局域网）和 docs/02-tailscale-funnel.md（Tailscale Funnel）
然后按其中的「给 AI Agent 的部署规范」和对应手册，帮我在这台电脑上安装并部署
dsh-remote-control 的远程控制。入口我选：局域网 + Tailscale Funnel。

要求：
1. 先检查我的系统、DSH 形态/版本、是否已有同名插件、配置文件位置，以及是否已有
   nginx / Cloudflare / Tailscale Serve/Funnel 等在用配置；我确认后再动手；
2. 需要交互登录（Tailscale/Cloudflare/SSH/域名）时提醒我本人操作，不要向我要密码、私钥或验证码；
3. 修改配置前备份，合并 JSON 字段而不是覆盖；手改后在面板点「应用更改」并验证（restart 类自动重启内核约 1 秒，无需重启 DSH）；
4. 不要公网开放 18765、不要打开 allowPublicAccessCode、不要把 token/访问码/凭据
   输出到对话、公开文档或 Git；
5. Tailscale Funnel 没有插件管理的隧道，不要等 tunnel.active=true；用 tailscale funnel status
   + 公网 URL + 另一台设备的浏览器蜂窝配对来验收；
6. 每一步告诉我实际验证到了什么（状态接口、URL、设备列表），不要编造成功；
   卡住就停在具体步骤并告诉我缺什么。
7. 升级已有安装时先读 docs/UPGRADING.md 并备份现有配置；手改文件后在面板点「应用更改」（不自动生效）；未知字段保留，旧别名读取兼容、写回迁移为规范字段；不写回 upstream 自动探测值。

我确认后你再开始。完成后告诉我：入口地址、怎么扫码、怎么撤销设备、日志/备份/回退位置。
```

只需要局域网时把 Tailscale 那行删掉；自建服务器或 Cloudflare 换成对应手册（`docs/03-vps-ssh-nginx.md` / `docs/04-cloudflare-tunnel.md`），并按该手册的 Agent 执行清单执行。

---

## 6. 常见问题（快速版）

| 现象 | 原因 / 处理 |
|---|---|
| 面板里没有「远程控制」 | 插件没启用、没重启 DSH、装错了目录（装了 `core/` 或 `bin/`），或同时存在旧版本 |
| 另一台设备打开公网网址只看到「这台设备尚未配对」 | **正常**。公网入口必须扫面板里该入口的二维码/一次性链接，不能直接开根网址 |
| 扫码后提示“配对链接已失效 / 二维码已失效” | 二维码过期或已用过（一次性）；在面板刷新后再扫，不要用旧截图/旧聊天链接 |
| 另一台设备刷新/重开后又要配对 | 每个入口独立 Cookie；确认扫的是同一个入口主机名；是否清了浏览器站点数据、用了无痕模式或禁用了站点 Cookie（iOS「阻止跨站点跟踪」一般不影响，但需允许站点 Cookie）；看面板设备是否还在。仅改端口不会让 Cookie 失效 |
| 局域网能开，出门打不开 | 局域网地址只在家中可用；出门需要 Tailscale Funnel / Cloudflare / 自建服务器中的一个 |
| 电脑重启后入口变了 / 打不开 | DSH 没启动，或端口/隧道地址变了；看面板和 `remote-control-url.txt`；Tailscale Funnel 必须用 `--bg` 开启才会在重启后自动恢复 |
| 公网入口 502 / 连不上 | 隧道没起来、DSH 没开、隧道目标端口不是实际插件端口；Tailscale 查 `tailscale funnel status`，Cloudflare 查后台连接器，VPS 查脚本日志与 `18766` 监听；见对应手册排查表 |
| 二维码扫不出来 | 用系统相机或 Safari/Chrome 扫，不要用会二次压缩/裁剪的 App；也可复制一次性链接到另一台设备的浏览器打开（保留完整 `#t=`） |
| 忘记访问码 / 访问码被锁 | 看面板，或读配置文件的 `accessCode`（不要公开）；在面板「更换访问码」即时生效（旧码立即失效，已配对设备不受影响），手改 `accessCode` 后点「应用更改」；连续输错达上限会临时锁定一段时间，等一会或改用二维码 |
| 想撤销某台设备 | 在面板「已配对设备」里移除（推荐）；只有要清空**全部**配对时才按 `statePath` 删除状态文件，见 [CONFIG · 重置](CONFIG.md#重置) |
| 面板改了设置什么时候生效？失败怎么办？ | `keepAwake` 与面板可编辑的 live 字段保存即时生效（不重启、不断连）；`allowPublicAccessCode` 面板/API 只读，手改后点「应用更改」即时生效、不重启；LAN/端口等面板字段保存后自动应用（约 1 秒内核重启，不重启 DSH；远程连接与隧道短暂中断、已配对设备无需重配）；启停/上游/隧道参数等只读字段需手改后点「应用更改」触发重启；字段级分类见 [CONFIG · 配置说明](CONFIG.md#配置说明)；存在可信回滚缓存时失败自动恢复上次成功配置，否则保留拒绝副本且不改盘；恢复未完成时按 [§4.1](#41-修改配置的标准流程) 点「重试恢复」或「运行诊断」并显示 `configPath`/`rejectedPath`。 |
| 手改配置后没生效 / 提示无法解析或只读怎么办？ | 先看状态 `configPath` 确认手改的是当前生效文件（`$DSH_HOME` 只读时生效的是 `.runtime` 下的可写副本）；手改后须在面板点「应用更改」才生效；BOM 可直接读取；整份无效时不覆盖文件，按 [§4.1](#41-修改配置的标准流程) 给出行列与 `configPath`（损坏原文另存为原样参考副本，副本路径只记内核 stderr 日志）；修正后先点「重新读取」，安全模式下再点「重启并恢复」（仅重新读取不会重启恢复）；生效配置仍只读时显示原因且 `keepAwake` 仍可切换。升级/回退/备份恢复见 [UPGRADING.md](UPGRADING.md)。 |
| 把设备登录有效期改小后设备少了？ | 超过新期限的已配对设备会在下一次内核启动时移除（本次保存若触发内核重启则立即移除），需要重新配对；应用前会先确认并显示提醒。详见 [§4.1](#41-修改配置的标准流程)。 |
| 上传大文件报 413 / 流式输出卡住 | 见对应渠道手册排查表（反代需关闭缓冲、放宽请求体上限与读超时） |
| 另一台设备的浏览器一直转圈 / 很慢 | 公网链路取决于隧道和所在网络；先测局域网是否正常；再看对应渠道手册 |
| 离开一会儿后另一台设备就连不上 / 页面一直转圈 | 电脑可能已因闲置睡眠或休眠。Windows 可在「设置 → 远程控制」打开「保持电脑唤醒」（默认关闭）：只在远程控制运行、接电源且未主动合盖或睡眠时有效，电池供电时仍可能休眠。另检查 DSH 是否仍在运行、网络或隧道是否断开 |

更多细节见各入口手册的排查表。

---

## 7. 其他文档

四本入口手册见上文[选入口](#1-先选入口)的表格。其他文档：

**用户文档**

- [根 README](../README.md)：插件功能与快速上手。
- [升级与迁移](UPGRADING.md)：兼容承诺、备份/恢复/回退与升级清单。
- [配置与状态参考](CONFIG.md)：配置字段、默认值、状态文件与本机管理接口。
- [架构说明](ARCHITECTURE.md)：设计取舍与隧道监督脚本契约。

**开发与维护**

- [贡献与开发](../CONTRIBUTING.md)：构建、测试与贡献流程。
- [示例说明](../examples/README.md)：示例脚本与 nginx 模板。
- [Node 宿主说明](NODE-HOST.md)：`relay.js`、`client.js` 与浏览器端模块。

问题反馈：<https://github.com/ki11a-Conton/dsh-remote-control/issues>
