# dsh-remote-control

从另一台设备（手机、平板或另一台电脑）用浏览器远程使用 **DSH Desktop**：本插件在这台电脑上运行一个 Rust 反向代理（`dsh-remote-core`），把 DSH 网页端原样带到**另一台设备的浏览器**，配对后即可看会话、发消息、点审批、看终端输出。插件自托管、不需要账号；跨网络时只经过你自己配置的入口。

> English: A self-hosted web remote for DSH Desktop. The plugin runs a local Rust reverse proxy on the computer hosting DSH, and another device's browser uses the DSH web UI through it with pairing tokens and device cookies. No cloud relay or account; public access only via tunnels or reverse proxies you configure. The documentation below is in Chinese.

## 入口索引

- **[部署总览（docs/README.md）](docs/README.md)**：选入口、通用安装/配对/安全规则、给 AI Agent 的部署规范、快速排查。
- **[升级与迁移（docs/UPGRADING.md）](docs/UPGRADING.md)**：兼容承诺、备份/恢复/回退与升级清单。
- [01 · 局域网（同一局域网 / 同一路由器，先配这个）](docs/01-lan-wifi.md)
- [02 · Tailscale Funnel（免服务器的外出入口）](docs/02-tailscale-funnel.md)
- [03 · 自建 VPS + SSH 反向隧道 + nginx](docs/03-vps-ssh-nginx.md)
- [04 · Cloudflare Tunnel（有域名时的固定 HTTPS 入口）](docs/04-cloudflare-tunnel.md)
- [CONTRIBUTING.md](CONTRIBUTING.md)：构建、测试、目录结构、实现要点与安全报告。

## 30 秒上手

1. 下载 [Releases](https://github.com/ki11a-Conton/dsh-remote-control/releases) 最新源码包（含 Windows x64 与 Linux x64 预编译内核），解压到固定目录；或 `git clone` 本仓库。
2. 在仓库根目录运行 `npm install --omit=dev`。
3. 在 DSH 设置 → 插件里安装本仓库根目录（Linux：`dsh plugin --profile web add <仓库路径>`），然后完全退出并重启 DSH。
4. 在这台电脑打开 **设置 → 远程控制**，确认「局域网访问」已开启，用另一台设备（与电脑同一局域网）扫描面板上的局域网入口二维码（如「局域网 · WLAN」）；扫不了就在这台设备的浏览器打开面板上的局域网地址，输入访问码。
5. 进入 DSH 后把地址加入书签。要出门用，按部署总览选择并配置一个公网入口，再扫该入口的二维码。

> 公网入口不能直接打开根网址，必须先扫面板上对应入口的二维码/一次性链接；每个入口单独配对。详见[总览 · 配对规则](docs/README.md#3-所有入口共用二维码链接与配对规则)。

## 功能

- **远程设备 = DSH 网页端**：另一台设备的浏览器拿到的就是 DSH Desktop 的网页端，能力与这台电脑的网页端一致。
- **自托管**：应用、配对、鉴权、代理都在电脑本地完成；数据是否离开电脑只取决于你配置的入口。
- **安全配对**：一次性高熵配对 token（放在 URL fragment 中）+ 设备 Cookie；公网入口默认禁用访问码。
- **四种入口**：局域网、Tailscale Funnel、自建 VPS + SSH 隧道 + nginx、Cloudflare Tunnel，可同时启用。
- **隧道随 DSH 启停**：配置 `tunnelScript` / `tunnels` 后由内核拉起监督脚本，DSH/插件退出时回收进程树。
- **设备管理、配置与中英文界面**：设置面板可查看已配对设备、刷新二维码、按设备移除，并在「高级与部署」编辑个人配置；设置面板随 DSH 界面语言实时切换。配对页与错误页（失效、错码/锁定、访问码关闭、公网拒码、502 等）中英双语，按 `Accept-Language` 的 q 值协商、未提供或非支持语言回退英文；错误页按钮按场景为「重新配对」或「重试」。管理页目前只有中文。
- **登录失效自动续期**：DSH 重启或升级后旧的网页登录 Cookie 会失效，远程设备再次打开入口时内核自动用新票据换一次登录并跳回应用，不需要重新扫码或重新配对。
- **保持电脑唤醒（仅 Windows，默认关闭）**：打开面板中的「保持电脑唤醒」开关后，远程控制运行期间电脑不会因闲置睡眠，屏幕照常熄灭；关闭或退出后恢复。只保证接电源且未主动合盖或睡眠；电池供电时仍可能休眠。
- **远程设备体验**：另一台设备的浏览器使用的就是 DSH 网页端；「添加工作区」用插件自带的目录浏览器，PDF 放大按浏览器真实画布上限渲染。
- **运行诊断**：设置面板「运行诊断」打开「诊断」弹窗，按「全部通过 / 需注意 / 未通过 / 可选 / 未识别」分级汇总 DSH 网页服务、局域网、配对、公网隧道与公网入口、保持唤醒的检查结果；远程服务未运行时只报「远程服务未运行」并跳过其余检查。仅本机可用，已配对远程设备不可访问。

## 工作原理

```text
另一台设备的浏览器（局域网 / 你的 HTTPS 公网入口）
      │
      ▼
反向代理 / 隧道（你自己提供）
      │
      ▼
Rust 内核 dsh-remote-core（由插件拉起，监听 18765）
  · HTTP + WebSocket 反向代理、配对页、设备 Cookie、访问码与限速
  · DSH 启动票据交换、401 重试、滑动续期
  · 管理 API（仅回环 + 随机 secret）、隧道监督脚本生命周期
      │  本机回环 HTTP / WS
      ▼
DSH 网页服务（端口每次启动自动探测）
      ▲
Node 薄包装 relay.js（DSH 宿主插件）
  · 注册本机路由 /__remote_control__/*
  · 把 DSH 网页端口与启动票据交给内核
  · 用 qrcode 给状态里的入口地址补二维码 SVG
```

**配对流程**：另一台设备未配对访问 → 配对页（局域网和 Tailscale 可输入访问码；公网默认只接受一次性 token）→ 配对成功 → 颁发设备 Cookie（`dsh_rc_device`）→ 进入 DSH 网页端。首次进入时内核用启动票据换取 DSH 自己的网页 Cookie，另一台设备不会看到 DSH 票据。

## 环境要求

- **电脑**：Windows 10 / 11 x64，或 Linux x64（glibc ≥ 2.31）。仓库随附这两个平台的预编译内核，正常使用不需要 Rust 工具链；其它架构或 musl 需[从源码构建](CONTRIBUTING.md#从源码构建)。
- **DSH**：正在运行并带插件管理器与网页端，兼容 DSH 0.2.x / 0.3.x / 0.4.x 插件接口（详见 [CONTRIBUTING · DSH 版本兼容性](CONTRIBUTING.md#dsh-版本兼容性)）。插件不是系统服务，DSH 关闭后另一台设备的访问入口随之停止。
- **Node.js ≥ 22 与 npm**：安装插件依赖时执行一次 `npm install --omit=dev`。上游 DSH 对 Node 的要求以所装 DSH 为准（`dsh web --help` 或官方说明）。
- **另一台设备**：手机、平板或另一台电脑，使用现代浏览器（Safari / Chrome），不需要安装 App。
- **可选**：Windows 上使用自建服务器 / Cloudflare Tunnel 的隧道监督脚本需要 PowerShell 7（脚本要求 `#requires -Version 7.0`）。

## 配置说明

配置文件位置：默认是用户主目录下的 `.dsh\remote-control-config.json`（Windows：`%USERPROFILE%\.dsh\remote-control-config.json`；Linux：`~/.dsh/remote-control-config.json`）；若设置了环境变量 `DSH_HOME`，两个平台都以 `$DSH_HOME/remote-control-config.json` 为准。首次启动自动生成；字段都在顶层 `config` 对象里。若 `$DSH_HOME` 对内核只读（受限令牌/沙箱启动）而插件目录可写，内核会把已有的有效 home 配置原样复制到插件目录 `.runtime\remote-control-config.json` 并改用该副本（原 home 文件不改动）；之后面板保存、备份都写在这个副本旁，实际生效路径以状态 `configPath` 为准，手改也要改该路径。
面板「高级与部署」与手改编辑同一份生效文件（以 `configPath` 为准）：`accessCodeEnabled`、`accessCode`、`allowPublicAccessCode`（面板/API 只读，手改后应用）、`pairTtlMinutes`、`deviceMaxAgeDays`、`publicBaseUrls`、`publicLabels` 及 `keepAwake` 保存即时生效（不重启、不断连）；面板可保存的 restart 字段 `lanAccess`（对应 `bind`）、`port` 保存后按需重启内核（约 1 秒，不重启 DSH；远程连接与隧道短暂中断、已配对设备无需重配，失败自动恢复上次成功配置）；`enabled`、`upstream`、隧道参数为面板/API 只读，需手改后点「应用更改」才触发内核重启。
手改文件后在面板点「应用更改」：BOM 可直接读取；整份无效时不覆盖文件、进入仅本机安全模式并给出行列/路径与只读副本，修正后先点「重新读取」，若处于安全模式再点「重启并恢复」（仅重新读取不会重启恢复）。详见[总览 · 修改配置的标准流程](docs/README.md#41-修改配置的标准流程) 与 [docs/UPGRADING.md](docs/UPGRADING.md)。
字段默认值与逐字段生效例外见下表；备份、恢复、回退与 Agent 升级清单见 [docs/UPGRADING.md](docs/UPGRADING.md)。

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | `false` 时插件仍加载，但不监听端口；面板/API 只读，手改后点「应用更改」（restart 类，约 1 秒重启内核） |
| `port` | `18765` | 另一台设备访问本机的请求端口。被占用或为 `0` 时自动改用其它空闲端口实际监听，**不改写 `config.port`**；实际端口看面板/状态 `effectivePort`（`requestedPort`/`portFallback`）；保存后按需重启内核约 1 秒，外部防火墙/隧道需指向实际端口 |
| `bind` | `["auto"]` | 监听地址。`auto` 自动发现本机私有 IPv4（10/8、172.16/12、192.168/16、100.64/10 Tailscale）并忽略回环；也可写具体 IP（如 `"192.168.1.50"`）或 `0.0.0.0`（所有 IPv4 接口，慎用，配好防火墙）；可写多个。面板「局域网访问」开关对应 `["auto"]`（开）与 `["127.0.0.1"]`（关）；自定义地址需手改后应用 |
| `accessCodeEnabled` | `true` | 是否启用访问码登录；默认仅局域网和 Tailscale 等非公网入口可用，`allowPublicAccessCode=true` 时公网入口也可用（不推荐）。没有已应用的局域网入口且未允许公网用码时，访问码暂无可用入口；保存即时生效（`POST /config`） |
| `accessCode` | 空 → 自动生成 6 位数字 | 6 位访问码；面板「更换访问码」可重新生成或自定义（`POST /access-code`），旧码立即失效、已配对设备不受影响；留空并重启会重新生成 |
| `allowPublicAccessCode` | `false` | 是否允许公网入口使用访问码。默认关闭，公网只接受一次性 token；开启后公网也可用访问码（风险较高，不建议）；面板/API 只读，需手改后应用 |
| `pairTtlMinutes` | `30` | 二维码/一次性配对 token 有效期（分钟）；修改保存即时生效 |
| `deviceMaxAgeDays` | `30` | 设备 Cookie 最长有效期（天）；期间持续使用会滑动续期。调小会缩短后续 Cookie 有效期，超龄设备只在下一次内核启动时清理（若本次保存同时触发内核重启则立即清理），需重新配对；修改保存即时生效 |
| `logLevel` | `"info"` | 日志级别：`silent` / `error` / `warn` / `info` / `debug`（当前预留，暂未生效） |
| `upstream` | `""` | 上游 DSH 网页地址，一般留空由插件自动探测；目前只支持本机 `http://` 上游。留空时用 `DSH_REMOTE_UPSTREAM` 的 fallback 作为运行时有效值，不写回文件；手改后点「应用更改」（触发内核重启） |
| `publicBaseUrl` | `""` | 单个公网入口 origin（旧字段，兼容用）；填了会与 `publicBaseUrls` 合并 |
| `publicBaseUrls` | `[]` | 公网入口 origin 列表（按顺序显示在面板/二维码里），例如 `["https://remote.example.com", "https://pc.tailxxxx.ts.net"]`。每项归一化为 origin（`http://` 或 `https://`；公网强烈建议 HTTPS）；修改保存即时生效 |
| `tunnelScript` | `""` | 可选的主隧道监督脚本绝对路径；非空时内核启动后拉起并保持运行，插件/DSH 退出时杀掉进程树。内核向脚本注入 `DSH_REMOTE_EFFECTIVE_PORT` / `DSH_REMOTE_CONFIG_PATH`；手改后点「应用更改」（触发内核重启）。契约见 [CONTRIBUTING · 隧道监督脚本契约](CONTRIBUTING.md#隧道监督脚本契约)。旧字段名 `hkTunnelScript` 仍兼容 |
| `tunnelPwsh` | `""` | 运行 `tunnelScript` 的 PowerShell 路径；留空时回退到环境变量 `DSH_REMOTE_PWSH`，再回退到 PATH 里的 `pwsh.exe`。旧字段名 `hkTunnelPwsh` 仍兼容 |
| `tunnels` | `[]` | 额外的独立隧道监督器列表，每项 `{name, script, pwsh}`，与主隧道同时运行、各自重启、插件退出时统一回收；`script` 为空的项忽略 |
| `publicLabels` | `{}` | 可选，公网入口显示名映射，键为主机名（如 `"dsh.example.com"`），值为短标签（显示为「公网入口 · <值>」）；未命中时 `*.ts.net` 显示「公网入口 · Tailscale Funnel」、`*.sslip.io` 显示「公网入口 · 自建服务器」，其它显示「公网入口 · <主机名>」；修改保存即时生效 |
| `keepAwake` | `false` | 仅 Windows：远程控制运行期间阻止电脑因闲置睡眠（Power Request），屏幕照常熄灭；在面板切换「保持电脑唤醒」即时生效（一般无需手改本项）。不改系统电源计划，不拦截主动睡眠或合盖，电池供电时仍可能休眠。生效配置仍对内核只读时，开关状态存于可写数据目录的 `remote-control-keep-awake.json`，启动时优先于本项；配置可写后会自动采纳并清除该覆盖文件 |

**契约常量**（代码中的默认值，仅此处为权威说明）：配对 token 为 32 字节随机值（base64url，43 字符）、一次有效、默认 30 分钟过期，配对成功后立即轮换；设备 Cookie 默认 30 天滑动续期；访问码 6 位数字，同一客户端 IP 10 分钟内连续输错 5 次锁定 10 分钟；请求体上限 128 MiB；默认访问端口 18765，示例 SSH 隧道远端端口 18766；设备 secret 只以 SHA-256 哈希形式保存。

**状态与生成文件**（与配置同目录）：

- `remote-control-state.json`：当前配对 token、过期时间与已配对设备列表（含设备 id、名称、User-Agent、时间戳与设备 secret 的哈希）。**不要外传**；删除它会让所有设备需要重新配对。
- `remote-control-url.txt`：启动时写入的人读状态（管理页地址、另一台设备的访问入口、配置文件与状态文件路径、诊断信息）。不含访问码与配对 token，但仍包含入口地址，谨慎分享。
- 若 `%USERPROFILE%\.dsh`（或 `$DSH_HOME`）对内核不可写，内核改用插件目录的 `.runtime/` 保存状态与配置（仍不可写时回退系统临时目录 `dsh-remote-control`）：状态会合并两处设备；配置则是首次启动时把 home 里已有的**有效**配置按字节复制为 `.runtime/remote-control-config.json`，之后以该可写副本为唯一生效文件（home 原文件不动、后续手改 home 不再生效；home 配置无效时不复制，仍在只读 home 上进入安全模式以便修复原文件）。状态接口的 `statePath` 与 `configPath` 显示实际路径。
- `remote-control-keep-awake.json`：仅在生效配置文件仍不可写（例如可写数据目录也不可用）时出现在可写数据目录，内容为 `{"enabled": true|false}`，保存「保持电脑唤醒」开关状态；启动时优先于配置文件里的 `keepAwake`。配置可写时启动会把它采纳进配置并删除，不会常驻。
- 配置文件包含访问码与隧道脚本路径，请视为敏感文件（已在 `.gitignore` 中排除）。

**重置**：

- 只重置全部已配对设备：先完全退出 DSH，再删除实际状态文件（以状态接口 `statePath` 为准；主目录与插件 `.runtime/` 两处都有时建议都删），重启 DSH 后重新配对。只移除某台设备请在设置面板「已配对设备」里操作。
- 只改访问码：在面板「更换访问码」即时生效（旧码立即失效、已配对设备不受影响）；手改 `accessCode` 后点「应用更改」（清空后重启会重新生成）。
- 完全重置：停止 DSH，删除上述两个 JSON 文件及 `remote-control-url.txt`（含 `.runtime` 下的副本，如有），重启 DSH 后会生成全新的配置、访问码与 token。

## 本机管理接口

设置面板不是唯一入口。DSH 本机网页服务上注册了以下路由（通常通过 `http://127.0.0.1:<DSH 端口>/...` 访问；DSH 端口每次启动可能变化，可看 `remote-control-url.txt` 或设置面板）：

| 路径 | 方法 | 说明 |
|---|---|---|
| `/__remote_control__/admin` | GET | 本机管理页：入口、二维码、访问码、设备列表、刷新/移除 |
| `/__remote_control__/status` | GET | 机器可读状态（JSON）：运行状态、版本、端口、地址、设备、隧道状态与 `statePath` |
| `/__remote_control__/refresh` | POST | 轮换配对 token 并返回新二维码；需要请求头 `x-dsh-remote-control: 1` |
| `/__remote_control__/revoke` | POST | 移除设备，body 为 `{"id":"<设备 id>"}`；需要请求头 `x-dsh-remote-control: 1` |
| `/__remote_control__/keep-awake` | POST | 切换「保持电脑唤醒」，body 为 `{"enabled":true\|false}`；需要请求头 `x-dsh-remote-control: 1`，返回完整状态。平台不支持时返回 501 |
| `/__remote_control__/config`、`/config/apply`、`/access-code` | GET/POST | 个人配置读写：`GET /config` 返回 ConfigView（无副作用）；`POST /config` 保存可编辑字段（`lanAccess` 即 LAN/`bind`、`port`、`accessCodeEnabled`、有效期、公网入口与标签等，不含只读字段）；`POST /config/apply` 应用外部手改（含只读字段 `enabled`/`upstream`/`tunnel*` 等）；访问码走 `POST /access-code`。需要已登录 DSH 会话与 `x-dsh-remote-control: 1`，未登录或校验失败返回 401/403；仅本机可用 |
| `/__remote_control__/doctor` | GET | 设置面板「运行诊断」打开「诊断」弹窗并调用本接口，返回 `{ok, checkedAt, version, items}`，每项为 `{id,code,status,params}`；`status` 为 `ok` / `warn` / `fail` / `info`（`info` 为可选提示，如未配对设备或未设置公网入口，不计需注意）；顶层 `ok` 仅表示没有任何 `fail`。服务未运行时只返回 `remote.stopped`；另含 `upstream.http`（上游返回不可用 HTTP 状态）与配对项 `accessCodeUsable`。仅本机可用，已配对远程设备不可访问 |

这些路由只注册在 DSH 自己的本机网页服务上，**不会**经反代暴露给另一台设备（反代对 `/__remote_control__/` 只开放 `/pair`，其余返回 404）。`status` 的 `tunnel` 是主隧道监督状态（`configured` / `managed` / `active` / `pid` / `parentPid` / `lastError` 等），`tunnels` 按同样格式列出所有通道（含 `name`）。`keepAwake` 报告开关状态：`supported`（平台是否支持）、`enabled`（已保存的开关）、`active`（内核已成功申请且尚未释放电源请求；系统可能因电池或用户主动睡眠提前撤销，不代表当前一定生效）、`error`、`acLine`（`ac` / `dc` / `unknown`）。

> `status` 输出包含访问码与带一次性 token 的配对链接，**不要**发到公开场合。自检步骤见[总览 · 安装后的自检](docs/README.md#24-安装后的自检)。

## 安全模型

- **无云中继、无账号**：插件不使用任何外部账号；应用逻辑、配对状态、设备 Cookie 都在本机。数据是否离开电脑只取决于你配置的隧道（SSH / Tailscale / Cloudflare 等）。
- **启动票据不出电脑**：DSH 的鉴权 URL 只通过带随机 secret 的回环 HTTP 交给 Rust 内核；另一台设备的浏览器仅持有设备 Cookie，拿不到 DSH 票据。
- **HTTPS 与访问策略**：公网入口必须由你的隧道/反代提供 HTTPS，不要把 18765 以明文 HTTP 直接映射到公网；公网默认只接受一次性二维码 token，不接受访问码。通用安全规则（二维码不外传、凭据保护、设备撤销等）统一见[总览 · 安全默认值](docs/README.md#42-安全默认值通用规则)。

## 已知限制

- 仅支持 Windows x64 与 Linux x64；macOS 未实测（Unix 代码路径应与 Linux 相同），其它架构无预编译内核。
- Rust 内核目前只支持本机 `http://` 上游，不接远程 HTTPS 上游。
- 请求体在内存中完整缓冲（上限见[配置说明](#配置说明)的契约常量），响应体流式透传；上游连接不做连接池，单用户场景足够，但不适合高并发。
- Tailscale Funnel 或 Cloudflare Token 服务不由插件托管，`tunnel.active` 不反映它们的状态（未配置其它主隧道时为 `false` 属正常）；`active: true` 也只代表监督脚本进程存活，不代表隧道已连通。
- 未发布 npm 包，也没有自动更新机制；升级请拉取最新代码并重启 DSH。
- **保持电脑唤醒**仅支持 Windows（Power Request）、默认关闭，只避免电脑因闲置睡眠；屏幕仍按系统设置熄灭。不保证电池供电场景：Modern Standby 机型在系统睡眠超时后约 5 分钟会被强制休眠；用户主动睡眠、合盖、低电量/过热保护、系统更新重启均不拦截，也不会唤醒已睡眠的电脑。用户主动睡眠或合盖唤醒后，需要在面板把开关关一下再开（或重启 DSH）才会重新生效。关闭开关、退出 DSH 或插件后恢复原本的睡眠行为。

## 参与开发

构建、测试、目录结构、DSH 兼容实现、旧内核 polyfill、`mod auth` 顺序注意事项、依赖与漏洞报告见 **[CONTRIBUTING.md](CONTRIBUTING.md)**。`npm test` 覆盖 Rust 内核、Node 包装器与浏览器兼容层；`node scripts/check-doc-links.mjs` 检查文档链接。欢迎 Issue / PR。

## 许可证

MIT，见 [LICENSE](LICENSE)。安全问题请走 GitHub Security Advisory 私下报告。
