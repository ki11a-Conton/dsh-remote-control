# 配置与状态参考 — 字段、文件与本机管理接口

本页是配置字段、默认值、生效方式、契约常量、状态与生成文件、重置和本机管理接口的唯一 home。
部署、配对与修改配置的操作流程见[部署总览](README.md)；升级、备份恢复与回退见[升级与迁移](UPGRADING.md)；设计决策、不变量与隧道监督脚本契约见[架构说明](ARCHITECTURE.md)；项目入口见[根 README](../README.md)。

## 配置说明

### 配置文件与生效路径

- 默认路径：`$DSH_HOME/remote-control/config.json`，`$DSH_HOME` 缺省为 Windows `%USERPROFILE%\.dsh`、Linux `~/.dsh`。本插件的配置、状态与派生文件都在这一目录内，见[生成文件](#生成文件)。
- 首次启动自动生成；文档根为 `{version, updatedAt, config}`，所有字段都在顶层 `config` 对象里（旧式扁平文件仍可读取，实际写回时收进 `config`）。
- 面板「高级与部署」与手改编辑同一份生效文件：路径以状态或 ConfigView 的 `configPath` 为准，手改也要改该路径。
- `$DSH_HOME` 对内核只读而可写数据目录存在时，内核首次启动把 home 里已有的**有效**配置按字节复制为 `<可写数据目录>/config.json`（relay 下即插件目录 `.runtime/config.json`）并改用该副本；原 home 文件不改动，之后副本是唯一生效文件（再改 home 不再生效），面板保存、备份都写在副本旁。
- 只读 home 下配置整份无效时不复制，仍指向只读 home 原文件并进入仅本机安全模式，以便修复原文件；数据目录回退顺序见[状态与生成文件](#状态与生成文件)。
- 读取兼容：UTF-8 BOM 与 CRLF 可直接读取；未知键原样保留；`hkTunnelScript` / `hkTunnelPwsh` 作为 `tunnelScript` / `tunnelPwsh` 的旧别名永久兼容读取，与规范键同值时以规范键为准，值不同则整份无效。
- 写回规范：只有实际发生写回（面板保存等有语义变化的写入，或可写且本次「应用更改」确有差异 / 确认后触发写入）才把旧别名迁移为规范字段 `tunnelScript` / `tunnelPwsh`，不再写出旧别名；`in-sync` 的「应用更改」是 no-op 不迁移，只读 home 不迁移；写入统一为无 BOM、LF 换行的嵌套 JSON，未知键保留。

### 生效方式

| 类别 | 字段 | 面板 / API | 手改文件后点「应用更改」 |
|---|---|---|---|
| 面板保存即时生效（live editable） | `accessCodeEnabled`、`pairTtlMinutes`、`deviceMaxAgeDays`、`publicBaseUrls`、`publicLabels`；面板独立流程：`accessCode`（`POST /access-code`）、`keepAwake`（`POST /keep-awake`） | 保存即时生效，不重启、不断连 | 即时生效，不重启 |
| 面板 / API 只读，手改后应用（live） | `allowPublicAccessCode`、`publicBaseUrl`（旧字段） | 只读（`POST /config` 拒收） | 即时生效，不重启 |
| 面板可保存，保存后按需重启内核 | `lanAccess`（`auto` → `bind: ["auto"]`，`loopback` → `bind: ["127.0.0.1"]`；当前 `bind` 为自定义地址时不能通过面板切换）、`port` | 保存后按需重启内核约 1 秒，不重启 DSH | 触发内核重启（`bind` / `port`） |
| 手改后应用并重启内核 | `enabled`、`upstream`、`tunnelScript`、`tunnelPwsh`、`tunnels`、自定义 `bind` 地址 | 只读 | 触发内核重启 |

- `accessCode` 在面板 / API 只能走 `POST /access-code`（`POST /config` 拒收 `accessCode`）；手改 `accessCode` 后点「应用更改」同样即时生效、不重启（手改值只 trim 并截断到 64 字符，见字段表）。
- `logLevel` 为预留字段：面板 / API 只读，手改后点「应用更改」不重启，但当前不产生效果。
- 面板保存 `lanAccess` / `port` 后的内核重启约 1 秒：不重启 DSH，远程连接与隧道短暂中断，已配对设备无需重配。
- 重启失败时：存在可信回滚缓存（`in-sync` 且缓存修订等于当前 `activeRevision`、字节哈希吻合）才自动恢复上次成功配置并重启；无缓存先重试启动一次，仍失败则写 `.rejected-*` 并 `rolledBack: false`、不改盘；缓存校验不过则写 `.rejected-*`、返回 `rolledBack: false` / `reason: cache-unverified`、不改盘（细节见[修改配置的标准流程](README.md#41-修改配置的标准流程)）。
- 手改文件后在面板点「应用更改」（`POST /config/apply`）才生效，面板不自动应用外部改动；内核读盘会返回 `external-change` / `pendingFields`，面板据此显示待应用字段。
- 影响类改动（切换 `lanAccess`、改 `port` / `enabled`、开启 `allowPublicAccessCode`、调小 `deviceMaxAgeDays`、关闭 `accessCodeEnabled`）应用前先确认。
- BOM 可直接读取；整份解析失败（JSON、字段类型或别名冲突）时不覆盖原文件，进入仅本机安全模式并给出行列 / 路径与原样参考副本（不参与启动、不再被内核改写，不是文件只读位；目录不可写时可能不生成，副本路径只记内核 stderr 日志，`/status` 与 ConfigView 不返回该路径）；修正后先点「重新读取」，若处于安全模式再点「重启并恢复」（仅重新读取不会重启恢复）。语义非法的改动（如 `upstream` 不是 `http://`、`bind` 不是合法地址）在写入前被拒绝（422 `config-invalid`），原文件不变。
- 备份、恢复、回退与 Agent 升级清单见[升级与迁移](UPGRADING.md)；操作步骤见[部署总览 · 修改配置的标准流程](README.md#41-修改配置的标准流程)。

### 字段默认值与边界

| 字段 | 默认值 | 说明、生效方式与边界 |
|---|---|---|
| `enabled` | `true` | `false` 时插件仍加载，但不监听端口；面板 / API 只读，手改后点「应用更改」触发内核重启（约 1 秒，不重启 DSH）。 |
| `port` | `18765` | 另一台设备访问本机的请求端口。被占用或为 `0` 时自动改用其它空闲端口实际监听，**不改写 `config.port`**；实际端口看面板 / 状态 `effectivePort`（`requestedPort`；`portFallback` 仅在 `requestedPort != 0` 且 `effectivePort != requestedPort` 时为 `true`，`port=0` 实际取得随机端口也不标为回退）；外部防火墙 / 隧道需指向实际端口。面板可保存（1–65535），保存后按需重启内核约 1 秒；手改后点「应用更改」同样触发内核重启。 |
| `bind` | `["auto"]` | 监听地址。`auto` 自动发现本机私有 IPv4（10/8、172.16/12、192.168/16、100.64/10）及接口名含 `tailscale` 的非私有 IPv4，并忽略回环；也可写具体 IP（如 `"192.168.1.50"`）或 `0.0.0.0`（所有 IPv4 接口，慎用，配好防火墙）；可写多个（1–16 项，每项须为 `auto`、`0.0.0.0`、`::` 或 IP 字面量）。面板「局域网访问」开关对应 `["auto"]`（开）与 `["127.0.0.1"]`（关）；自定义地址需手改后点「应用更改」，触发内核重启。 |
| `accessCodeEnabled` | `true` | 是否启用访问码登录；默认仅局域网和 Tailscale 等非公网入口可用，`allowPublicAccessCode=true` 时公网入口也可用（不推荐）。没有已应用的局域网入口且未允许公网用码时，访问码暂无可用入口（`status.accessCodeUsable=false`）。面板保存即时生效（live，不重启）。 |
| `accessCode` | `""` → 自动生成 6 位数字 | 访问码。面板「更换访问码」调用 `POST /access-code`：`regenerate` 重新生成，`set` 只接受 6 位数字；旧码立即失效，已配对设备不受影响，即时生效。手改后点「应用更改」也即时生效、不重启；手改值只做 trim 与 64 字符截断，非 6 位数字在面板标为自定义格式（`custom`）。生效文件可写且 `accessCodeEnabled=true` 时，留空会在内核启动时重新生成，`POST /config/apply` 与开启访问码登录的保存也会补生成；只读 home 下不生成并记 `access-code-unavailable` 警告。 |
| `allowPublicAccessCode` | `false` | 是否允许公网入口使用访问码。默认关闭，公网只接受一次性 token；开启后公网也可用访问码（风险较高，不建议）。面板 / API 只读；手改后点「应用更改」即时生效、不重启（开启前需确认）。 |
| `pairTtlMinutes` | `30` | 二维码 / 一次性配对 token 有效期（分钟，1–10080）；读取配置文件时越界归一化为 `30`；面板提交前在前端提示范围错误、不发送请求，直接 `POST /config` 越界由内核返回 400 `validation-failed`；修改保存即时生效。 |
| `deviceMaxAgeDays` | `30` | 设备 Cookie 最长有效期（天，1–3650）；读取配置文件时越界归一化为 `30`；面板提交前在前端提示范围错误、不发送请求，直接 `POST /config` 越界由内核返回 400 `validation-failed`；期间持续使用会滑动续期。调小会缩短后续 Cookie 有效期；超龄设备只在下一次内核启动时清理（本次保存同时触发内核重启则立即清理），需重新配对。修改保存即时生效。 |
| `logLevel` | `"info"` | 日志级别：`silent` / `error` / `warn` / `info` / `debug`（非法值归一化为 `"info"`；当前预留，暂未生效）。 |
| `upstream` | `""` | 上游 DSH 网页地址，一般留空由插件自动探测；只支持 `http://` 上游（面向本机 DSH 网页服务；`https` 或无效地址会被拒绝）。留空时用环境变量 `DSH_REMOTE_UPSTREAM` 作为运行时有效值，不写回文件。面板 / API 只读；手改后点「应用更改」，触发内核重启。 |
| `publicBaseUrl` | `""` | 单个公网入口 origin（旧字段，兼容用）；填了会与 `publicBaseUrls` 合并去重。手改后点「应用更改」即时生效、不重启。 |
| `publicBaseUrls` | `[]` | 公网入口 origin 列表（按顺序显示在面板 / 二维码里），例如 `["https://remote.example.com", "https://pc.tailxxxx.ts.net"]`。每项归一化为 origin（仅 `http://` 或 `https://`，丢弃路径 / 查询 / 片段；公网强烈建议 HTTPS），自动去重；`POST /config` 由内核校验最多 16 项（超限返回 400 `validation-failed`，`reason: too-many`）；面板只逐项校验 URL 格式，不预检数量；修改保存即时生效。 |
| `tunnelScript` | `""` | 可选的主隧道监督脚本绝对路径；非空时内核启动后拉起并保持运行，插件 / DSH 退出时杀掉进程树。内核向脚本注入 `DSH_REMOTE_EFFECTIVE_PORT` / `DSH_REMOTE_CONFIG_PATH`；脚本契约见[架构说明](ARCHITECTURE.md)。旧字段名 `hkTunnelScript` 读取兼容，实际写回时迁移为 `tunnelScript`，不再写出旧别名（`in-sync` 的 apply 不迁移，只读 home 不迁移）。手改后点「应用更改」，触发内核重启。 |
| `tunnelPwsh` | `""` | 运行 `tunnelScript` 的 PowerShell 路径；留空时回退到环境变量 `DSH_REMOTE_PWSH`，再回退到 PATH 里的 `pwsh.exe`（Unix 上留空则直接执行脚本）。旧字段名 `hkTunnelPwsh` 读取兼容并同样在实际写回时迁移（`in-sync` 的 apply 不迁移，只读 home 不迁移）。手改后点「应用更改」，触发内核重启。 |
| `tunnels` | `[]` | 额外的独立隧道监督器列表，每项 `{name, script, pwsh}`，与主隧道同时运行、各自重启、插件退出时统一回收；`script` 为空的项忽略；`name` 留空自动命名为 `tunnel-<n>`。手改后点「应用更改」，触发内核重启。 |
| `publicLabels` | `{}` | 可选，公网入口显示名映射，键为主机名（如 `"dsh.example.com"`），值为短标签（显示为「公网入口 · <值>」）；键归一化为 trim、去前导 `*.` 与末尾 `.`、转小写，最长 253 字符；值 trim 后最长 64 字符；`POST /config` 由内核校验最多 32 项（超限返回 400 `validation-failed`，`reason: too-many`）；面板逐项校验标签长度 ≤64（空标签允许，保存时忽略该项、沿用默认标签），不预检数量。未命中时 `*.ts.net` 显示「公网入口 · Tailscale Funnel」、`*.sslip.io` 显示「公网入口 · 自建服务器」，其它显示「公网入口 · <主机名>」。修改保存即时生效。 |
| `keepAwake` | `false` | 仅 Windows：远程控制运行期间阻止电脑因闲置睡眠（Power Request），屏幕照常熄灭；在面板切换「保持电脑唤醒」即时生效（`POST /keep-awake`，一般无需手改本项），手改后点「应用更改」也即时生效。非 Windows 仅「开启」返回 501 `keep-awake-unsupported`，「关闭」/ 重复关闭走幂等成功。不改系统电源计划，不拦截主动睡眠或合盖，电池供电时仍可能休眠（Modern Standby 机型在系统睡眠超时后约 5 分钟可能被强制休眠；主动睡眠或合盖唤醒后，需在面板把开关关一下再开，或重启 DSH，才会重新生效）。生效配置对内核只读或写入失败（仅 `ReadOnly` / `WriteFailed`）且可写数据目录可用时，开关状态存于 `<可写数据目录>/keep-awake.json`，启动时优先于本项；`Invalid` / `Missing` / `Conflict` 不走覆盖文件；配置可写后在启动时采纳并删除该覆盖文件。 |

## 契约常量

以下为代码中的默认值与上限，仅本页为权威说明：

- 配对 token：32 字节随机值，base64url 无填充（43 字符），一次有效；默认 30 分钟过期（`pairTtlMinutes`，可调 1–10080），配对成功后立即轮换。
- 设备 Cookie（`dsh_rc_device`）：默认 30 天滑动续期（`deviceMaxAgeDays`，可调 1–3650；持续使用时内核刷新 `Max-Age` / `Expires`，并更新设备 `lastSeenAt`）。
- 访问码：6 位数字；同一客户端 IP 在 10 分钟窗口内累计 5 次错误则锁定 10 分钟（不影响一次性二维码 / 链接）。失败计数仅保存在内核内存、仅用于访问码路径；配对 POST token 成功或输入正确访问码会清除该 IP 计数，旧式 `GET ?t=` 配对不清计数。
- 请求体上限：128 MiB（内存中完整缓冲，响应体流式透传）。
- 默认访问端口 18765；示例 SSH 隧道远端端口 18766。
- 内核重建：基础退避 1 秒、逐次翻倍、上限 30 秒、默认预算 5 次；内核稳定运行 60 秒后预算归零，人工恢复成功也归零。
- 重建等待：请求等重建最多等 `RESTART_WAIT_TIMEOUT_MS`（10 秒）才返回 `503 core-restarting` 与 `retry-after: 1`；首次启动不受该上限约束，由 `CORE_READY_TIMEOUT_MS`（15 秒）封顶。
- 重建策略覆盖：环境变量 `DSH_REMOTE_CORE_RESTART_BASE_MS` 覆盖基础退避（低于 20 或非数值视为未设置，回退默认 1000 毫秒），`DSH_REMOTE_CORE_RESTART_STABLE_MS` 覆盖稳定窗口（同样规则，回退默认 60000 毫秒），`DSH_REMOTE_CORE_RESTART_ATTEMPTS` 覆盖预算（`0` 关闭自动重建，仅用于测试与排障）。
- 设备 secret 只以 SHA-256 哈希形式保存（配置与状态文件中都没有明文 secret）。
- 面板访问：`panelAccess` 默认 `false`；为 `true` 的设备可使用远程管理面板（控制面接口），与它在 DSH 里的会话、终端能力无关。本机（回环直连 DSH 端口）不写入设备表，也不受该字段影响，始终有面板，因此不存在把全部面板都收回的死锁。

## 状态与生成文件

以下文件都在同一个 **base 目录**内，不再散落在 `$DSH_HOME` 根。实际路径以 `GET /__remote_control__/status` 的 `statePath` / `configPath`，或 `/config` ConfigView 的 `configPath` 为准。

base 目录内固定为 `config.json`、`state.json`、`keep-awake.json`、`url.txt` 与 `backups/`；换目录时整套文件一起换，不留半套。

### 数据目录回退

- `$DSH_HOME` 对内核可写且目录可信时，base 为 `<DSH_HOME>/remote-control`（以 0700 创建）；可写但不可信（group/other 可写）时不采用其中的配置与状态，改走可写数据目录。
- 否则先试 `DSH_REMOTE_DATA_DIR`（relay 传入插件目录）下的 `.runtime/`；仍不可用或不可信时回退**当前用户私有**的应用数据目录（Unix `<tmp>/dsh-remote-control-<euid>`，以 0700 创建；Windows `%LOCALAPPDATA%\dsh-remote-control`，由 OS 按用户隔离并继承受限 ACL）；都不可用时退回 `<DSH_HOME>/remote-control` 并关闭状态的读与写。
- 可信目录的判据：是真实目录、不是符号链接/联结、属于当前用户（Unix 比对 euid）、且 group/other 不可写；Windows 侧不解析 ACL，靠 `%LOCALAPPDATA%` 按用户隔离这一事实。状态文件本身也要通过：普通文件、非符号链接、Unix 下同主且不可被他人写。
- 旧版共享的 `<tmp>/dsh-remote-control/` 在两个平台都**不再进入候选**：不读取、不合并、不删除，那类无法确认来源的状态按「忽略并重新配对」处理。
- 后果：home 或挂载点权限过宽（如 0775/0777）、或不支持权限位的文件系统（exFAT、部分网络挂载）会被判为不可信，此时状态不会落盘，`/status.warnings` 给出 `state-not-saved`；把目录修为 `700` 后重启即可恢复。
- 状态：home 只读时写到可写数据目录；home 里若有旧状态文件，会与可写目录按设备 id 合并（设备主体取较新 `lastSeenAt`；`panelAccess` 取较新 `panelAccessUpdatedAt`，平手仅双方一致才保留；配对 token 取过期更晚者），之后以 `statePath` 为准。home 恢复可写后，每次启动仍会把遗留的回退状态并入当前权威位置，写回成功后删除这些遗留文件（仅当权威位置是 home 时）。删除设备会写入墓碑 `revoked`，合并时按墓碑时间戳丢弃更早创建的同一 id，因此被移除的设备不会借旧文件复活；状态文件记录所属 `home`，属于其它 home 的遗留文件既不并入也不删除。没有该标记的旧文件视为本 home，首次启动并入后即带标记；此时若另一个 home 正共用同一回退目录，它的旧状态会被认领，那台机器上的设备需要重新配对。
- 配置：见[配置文件与生效路径](#配置文件与生效路径)；home 只读且配置有效时首次按字节复制到可写数据目录的 `config.json`，之后该副本为唯一生效文件。
- 旧布局迁移：内核在任何读取之前把 `$DSH_HOME` 根（以及 `.runtime`、私有回退目录）里的旧文件搬进 base，旧 config/state 的原字节先复制到 `backups/pre-layout-<ts>/`；迁移幂等，失败只保留原样并记 stderr。步骤与降级恢复见[升级与迁移](UPGRADING.md)。
- 迁移失败时旧文件留在原处不删：base 缺配置就按旧文件字节种入（访问码与配对不变），状态按旧文件合并；`backups/pre-layout-<ts>/` 最多保留 5 份最新。

### 生成文件

- `state.json`：当前配对 token、过期时间与已配对设备列表（含设备 id、名称、User-Agent、时间戳、`panelAccess`、`panelAccessUpdatedAt` 与设备 secret 的 SHA-256 哈希；旧文件的 `admin` / `adminUpdatedAt` 只作读取别名），以及删除墓碑 `revoked` 与所属 `home`。**不要外传**；删除它会让所有设备需要重新配对。安全模式下不写状态文件。
- `url.txt`：启动时写入的人读状态（管理页地址、另一台设备的访问入口、配置文件与状态文件路径、诊断信息）。不含访问码与配对 token，但仍包含入口地址，谨慎分享。
- `keep-awake.json`：仅当持久化开关写入得到 `ReadOnly` / `WriteFailed`（生效配置文件对内核只读或写入失败）、且可写数据目录存在并可写时，写入 `<可写数据目录>/keep-awake.json`，内容为 `{"enabled": true}` 或 `{"enabled": false}`，保存「保持电脑唤醒」开关状态。启动时优先于配置文件里的 `keepAwake`；配置可写后在启动时采纳并删除（成功写回 `keepAwake` 时也删除）；配置整份无效（安全模式）时不采纳，`Invalid` / `Missing` / `Conflict` 不走覆盖文件（返回错误且不写覆盖文件）。
- `backups/config-<YYYYMMDD-HHMMSS>.json`：内核改写已有配置前保存的原字节（UTC 时间戳，保留最近 5 份）。
- `backups/config.corrupt-<YYYYMMDD-HHMMSS>.json`：整份无效时内核另存的原样参考副本（UTC，不覆盖已有副本；原字节含 BOM / CRLF 一并保留，不参与启动、不再被内核改写，不是文件只读位；base 的 `backups/` 不可写时可能不生成，路径只记内核 stderr 日志，`/status` 与 ConfigView 不返回该路径）。
- `backups/config.rejected-<YYYYMMDD-HHMMSS>.json`：重启失败时 relay 另存的被拒副本。
- `backups/pre-layout-<YYYYMMDD-HHMMSS>/`：旧布局迁移前的 config / state 原字节，用于降级恢复。
- 配置文件包含访问码与隧道脚本路径，请视为敏感文件；`/remote-control/`、旧的 `remote-control-*.json` 与 `.runtime/` 已在 `.gitignore` 中排除，`backups/` 里的副本同等对待。

## 重置

- 只重置全部已配对设备：先完全退出 DSH，再删除实际状态文件（以 `GET /__remote_control__/status` 的 `statePath` 为准；`<home>/remote-control/` 与插件 `.runtime/` 两处都有时建议都删），重启 DSH 后重新配对。只移除某台设备请在设置面板「已配对设备」里操作（或 `POST /__remote_control__/revoke`）。
- 只改访问码：在面板「更换访问码」即时生效（旧码立即失效、已配对设备不受影响）；也可手改 `accessCode` 后点「应用更改」。生效文件可写且 `accessCodeEnabled=true` 时，清空后重启会重新生成 6 位数字。
- 完全重置：停止 DSH，删除 base 目录（含 `config.json`、`state.json`、`url.txt`、`keep-awake.json` 与 `backups/`）的所有副本——`<home>/remote-control/`，以及 home 不可用时改用的 `.runtime/` 或每用户私有目录（它们本身就是 base），连同 `configPath` / `statePath` 指向的文件；重启 DSH 后会生成全新的配置、访问码与 token。`backups/` 里的备份与副本不参与启动，可一并删除。

## 本机管理接口

设置面板不是唯一入口。以下路由注册在 DSH 自己的本机网页服务上，通常经 `http://127.0.0.1:<DSH 端口>/__remote_control__/...` 访问；DSH 端口每次启动可能变化，可看 `remote-control/url.txt` 或设置面板。

- 方法：只有 `/__remote_control__/config` 同时支持 `GET` 与 `POST`；`/config/apply`、`/access-code`、`/device-panel` 仅 `POST`；`/status`、`/admin`、`/doctor` 仅 `GET` / `HEAD`；`/refresh`、`/revoke`、`/keep-awake` 仅 `POST`。方法不符返回 405 与 `Allow` 头。
- 请求头：`POST /__remote_control__/refresh`、`/revoke`、`/device-panel`、`/keep-awake` 与 `POST /__remote_ui__/dirs` 需要 `x-dsh-remote-control: 1`（缺失返回 403）；`GET /__remote_control__/status`、`/admin`、`/doctor` 不要求该头。
- 配置门禁：`/__remote_control__/config`（GET/POST）、`/config/apply`、`/access-code` 需要已登录的 DSH 会话（未登录或校验失败返回 401 / 403），并在 handler 内校验 `x-dsh-remote-control: 1`、回环对端、回环 `Host`（含 DSH 端口）与同源 `Origin` / `Sec-Fetch-Site`；写请求还要求 `Content-Type: application/json`（否则 415）。这些检查对内核代理请求恒真，远程可达性只由内核白名单决定（见「暴露范围」）。
- 请求体上限：配置三路由 32 KiB，其它本机写路由 16 KiB；超限时配置三路由返回 413 `payload-too-large`，其余本机写路由返回 400 `bad-json`。

| 路径 | 方法 | 说明 |
|---|---|---|
| `/__remote_control__/admin` | GET, HEAD | 本机管理页：入口、二维码、访问码、设备列表、刷新 / 移除。不要求 `x-dsh-remote-control`。 |
| `/__remote_control__/status` | GET, HEAD | 机器可读状态（JSON）：运行状态、版本、端口、地址、设备、隧道状态、`configPath` 与 `statePath` 等（结构见下）。不要求 `x-dsh-remote-control`；非安全模式下配对 token 为空或过期时轮换并写状态文件。含访问码与一次性 token，注意保密；访问码对面板设备本就可见，与其「改成自己知道的值」的能力等价，因此不做遮蔽。 |
| `/__remote_control__/refresh` | POST | 轮换配对 token 并返回新二维码（完整状态）；需要 `x-dsh-remote-control: 1`。 |
| `/__remote_control__/revoke` | POST | 移除设备，body 为 `{"id":"<设备 id>"}`；需要 `x-dsh-remote-control: 1`，返回完整状态。 |
| `/__remote_control__/device-panel` | POST | 设置设备的面板访问，body 为 `{"id":"<设备 id>","panelAccess":true 或 false}`；需要 `x-dsh-remote-control: 1`，成功时返回完整状态。请求体非 JSON 或字段缺失返回 400（`bad-json` / `missing-id` / `missing-panel-access`），未知 id 返回 404 `unknown-device`，安全模式返回 503 `state-readonly`，状态文件写入失败返回 503 `state-write-failed`（body 带 `applied: true`：改动已在本进程生效，重启后会回到改动前的值）；内核响应无法解析时 relay 返回 502 `bad-core-response`。接口本身不区分调用设备，面板只是不对「当前设备」那一行提供开关（见 [ARCHITECTURE](ARCHITECTURE.md)）。 |
| `/__remote_control__/keep-awake` | POST | 切换「保持电脑唤醒」，body 为 `{"enabled": true 或 false}`；需要 `x-dsh-remote-control: 1`，返回完整状态。非 Windows 仅「开启」返回 501 `keep-awake-unsupported`，「关闭」/ 重复关闭幂等成功；配置无效 422，其它 500。 |
| `/__remote_control__/config` | GET | 个人配置视图 `ConfigView`（字段以代码 `config_view` 为准，含 `ok`、`apiVersion`、`pluginVersion`、`safeMode`、`configPath` / `writePath`、`backupPath`、`backupsPath`（本次 base 的 `backups/`，派生副本只会写在这里）、`exists`、`writable`、`state`、`revision` / `activeRevision`、`mtimeMs`、`size`、`parseError`、`pendingFields`、`restartRequired` / `restartFields`、`warnings`、`values`（可编辑字段）、`readOnly`、`accessCode` 元数据（`configured` / `length` / `format`，不回显访问码）、`preservedUnknownKeys`、`upstreamSource` 等）。无副作用：不轮换 token、不写状态文件。需要已登录 DSH 会话 + 该头 + 同源 / 回环门禁。 |
| `/__remote_control__/config` | POST | 保存面板可编辑字段，body 为 `{baseRevision, changes, confirm?}`；`changes` 仅允许 `lanAccess`、`port`、`accessCodeEnabled`、`pairTtlMinutes`、`deviceMaxAgeDays`、`publicBaseUrls`、`publicLabels`（`accessCode` 只能走 `/access-code`，`keepAwake` 只能走 `/keep-awake`，只读字段返回 400 `field-not-editable`）。返回 `{ok, changed, restartRequired, restarted, restartFields, liveApplied, config}`（`config` 为最新视图）；`lanAccess` / `port` 变化时由 relay 按需重启内核约 1 秒。需要已登录 DSH 会话 + 该头 + 同源 / 回环门禁。 |
| `/__remote_control__/config/apply` | POST | 应用外部手改（含只读字段 `enabled` / `upstream` / `tunnel*` 等），body 为 `{baseRevision, confirm?}`；有重启字段差异时返回 `restartRequired` 并触发内核重启，否则即时替换运行快照。需要已登录 DSH 会话 + 该头 + 同源 / 回环门禁。 |
| `/__remote_control__/access-code` | POST | 访问码单独流程，body 为 `{baseRevision, action, value?, confirm?}`；`action` 为 `regenerate` 或 `set`，`set` 的 `value` 只接受 6 位数字（否则 400 `access-code-invalid`），`regenerate` 生成与当前不同的 6 位数字；返回 `accessCode` 元数据（`configured` / `length` / `format`，不回显明文）与 `config` 视图，即时生效。需要已登录 DSH 会话 + 该头 + 同源 / 回环门禁。 |
| `/__remote_control__/doctor` | GET, HEAD | 运行诊断：设置面板「运行诊断」打开「诊断」弹窗并调用本接口，返回 `{ok, checkedAt, version, items}`（结构见下）。不要求 `x-dsh-remote-control`。 |
| `/__remote_ui__/dirs` | POST | 不在 `/__remote_control__` 命名空间；供已配对远程设备的目录选择器（「添加工作区」）调用，body 为 `{path}`（空串为默认起点），返回目录列表；仅 `POST` 且需要 `x-dsh-remote-control: 1`。 |

### `status` 返回结构

- 顶层字段：`version`、`running`、`enabled`、`upstream` / `upstreamSource`、`port` / `requestedPort` / `effectivePort` / `portFallback`、`lanAccess`、`deviceMaxAgeDays`、`pairExpiresAt`、`accessCodeEnabled`、`accessCode`（仅访问码登录启用时非空）、`accessCodeUsable`、`accessCodePublic`、`allowPublicAccessCode`、`addresses`、`devices`、`warnings` / `errors` / `issues`、`configState`、`configPath`、`statePath`、`adminPath`、`qrDiagnostic`、`tunnel`、`tunnels`、`keepAwake`、`coreSupervisor`。
- `addresses[]`：每项 `{address, kind, label, url, qrSvg}`；`kind` 为 `public` / `lan` / `tailscale`，relay 用 `qrcode` 为每个入口生成 `qrSvg`。
- `devices[]`：每项 `{id, name, createdAt, lastSeenAt, panelAccess}`；`panelAccess` 表示该设备可使用远程管理面板，默认 `false`；不含 token 哈希与 secret。
- `tunnel`：首条隧道监督状态（主通道 `tunnelScript` 优先；未配置主通道而配置了 `tunnels[]` 时反映第一条额外隧道），字段含 `configured` / `managed` / `active` / `pid` / `parentPid` / `spawnCount` / `lastExit` / `lastError` 等；`tunnels` 按同样格式列出所有通道（含 `name`）。`active: true` 只表示监督脚本进程存活，不代表隧道已连通；Tailscale Funnel 或 Cloudflare Token 服务不由插件托管，`tunnel` 不反映它们的状态（未配置其它隧道时为 `false` 属正常）。
- `keepAwake`：`supported`（平台是否支持）、`enabled`（已保存的开关）、`active`（内核已成功申请且尚未释放电源请求；系统可能因电池或用户主动睡眠提前撤销，不代表当前一定生效）、`error`、`acLine`（`ac` / `dc` / `unknown`）。
- `coreSupervisor`：`restarts`（累计自动重建次数）、`attempts`（当前连续重建尝试数；内核稳定运行 60 秒后或人工恢复成功后归零）、`recovering`（是否已排期重建或正在重建）、`nextRestartInMs`（距下一次尝试的毫秒数，0 表示未排期）、`exhausted`（预算耗尽，需人工恢复）、`lastExit`（`{code, signal, at, stderr}`：`stderr` 是退出那一刻的最后 5 行内核 stderr，重建成功也不会丢）与 `lastStderr`（当前这一代内核的最近 5 行，重建后清空）；同一字段也出现在 `/status` 的 `503 core-restarting` 与 `503 rust-core-unavailable` 响应体里。
- `configState`：`state`（`in-sync` / `external-change` / `invalid` / `missing`）、`pendingFields`、`revision`、`mtimeMs`、`parseError`、`writable`、`safeMode`；只含状态摘要，不含配置值。

### `doctor` 返回结构

- 返回 `{ok, checkedAt, version, items}`，每项为 `{id, code, status, params}`；`status` 为 `ok` / `warn` / `fail` / `info`。
- `info` 为可选提示（如未配对设备 `pairing.empty`、未设置公网入口 `public.missing`），不计需注意；顶层 `ok` 仅表示没有任何 `fail`（存在 `warn` / `info` 时仍可为 `true`）。
- 检查项覆盖 `upstream.*`（含 `upstream.http`，上游返回不可用 HTTP 状态）、`lan.*`、`pairing.ok`（含 `accessCodeUsable`） / `pairing.empty`、每个已配置隧道的项（id `tunnel-<name>`，code `tunnel.ok` / `tunnel.stopped`）、每个公网入口（id `public-<host>`，code `public.ok` / `public.http` / `public.timeout` / `public.fail`，按入口配置的 `http` / `https` origin 发起实际探测；公网强烈建议 HTTPS）与 `keepawake`（`awake.inactive`）。
- 设置面板「诊断」弹窗把未知 `status` 值显示为「未识别」，按前向兼容处理，不当作 `fail` 也不丢弃。
- 核心存活但未监听（`status.running === false`：`enabled=false`、绑定失败、仅本机安全模式）时，doctor 只返回一项 `remote.stopped`（`status: fail`、`ok: false`），其余检查跳过。
- 核心进程不可达（未启动、已退出或管理端口不可用）时，`/status` 与 `/doctor` 由 relay 返回 503 `{"error":"rust-core-unavailable","message":…}`；内核重启期间返回 503 `{"error":"core-restarting",…}` 并带 `Retry-After: 1`。配置三路由在同样情况下返回 503 结构化错误（`ok: false`，`error.code` 为 `core-unavailable` / `core-restarting`）。
- 本机可直接访问；远程只有 `panelAccess` 为真的设备经内核白名单可用（见「暴露范围」）。

### 暴露范围

- 这些路由只注册在 DSH 自己的本机网页服务上；内核在远程监听端口上只提供 `/__remote_control__/`（配对页）、`/__remote_control__/pair`（配对页 / 配对提交，GET / POST）与 `/__remote_control__/whoami`（任何已配对设备可读的面板访问探测，响应结构见 [ARCHITECTURE · 鉴权、配对与 Cookie](ARCHITECTURE.md#鉴权配对与-cookie)），其余 `/__remote_control__/*` 仅对 `panelAccess` 为真的设备按固定白名单放行：`status`、`doctor`、`refresh`、`revoke`、`keep-awake`、`config`、`config/apply`、`access-code`、`device-panel`。白名单外（含 `/admin` 本机管理页）一律返回 404，WebSocket 升级同样 404。
- 含反斜杠（`\`，含编码形式 `%5c`）、点段（`.` / `..`）或编码点段（`%2e`，大小写不限）的远程路径在判定前直接返回 400（只看 path，query 不参与）：上游 URL 解析器把反斜杠也当分隔符，并把点段折叠，只按字面前缀判定会被绕过。
- `/__remote_ui__/dirs` 不在 `/__remote_control__` 命名空间，是有意经反代为已配对远程设备开放的宿主路由：远程设备配对后的目录选择器通过它列目录；未配对请求在到达该路由前就被内核拒绝。它仍然只接受 `POST` 且要求 `x-dsh-remote-control: 1`。
- `GET /__remote_control__/status`、`/admin`、`/doctor` 在本机 DSH 端口可直接访问；其中 `/status` 与 `/doctor` 另对上表的远程 `panelAccess` 为真的设备开放，`/admin` 仍只在本机可用。不要把 DSH 端口映射到公网，也不要把它写进反代配置。

> `status` 输出包含访问码与带一次性 token 的配对链接，**不要**发到公开场合。自检步骤见[部署总览 · 安装后的自检](README.md#24-安装后的自检)。
