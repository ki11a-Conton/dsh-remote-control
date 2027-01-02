# 升级与迁移

本页是升级、兼容、备份/恢复/回退与 Agent 升级清单的唯一入口；日常操作见 [部署总览 · 修改配置的标准流程](README.md#41-修改配置的标准流程)，字段与默认值见 [CONFIG · 配置说明](CONFIG.md#配置说明)。

## 兼容承诺

- v3.7.0 之前版本（v3.6.2 及更早）的 `remote-control-config.json` 可直接使用：首次启动会把它移进 `$DSH_HOME/remote-control/`，无需手动迁移。
- 旧字段与 `hkTunnelScript` / `hkTunnelPwsh` 别名永久保持读取兼容；在面板保存，或配置可写、手改后点「应用更改」确有语义变化而实际写回时，迁移为规范字段（`tunnelScript` / `tunnelPwsh`）；in-sync 的 apply no-op 不迁移，只读 home 不迁移；未知字段保留。
- 状态文件（`state.json`）的设备字段在 v3.7.6 由 `admin` / `adminUpdatedAt` 改名为 `panelAccess` / `panelAccessUpdatedAt`：旧文件按旧键名读入，之后任何一次状态写入都只写新键名。回退到更早的内核会把这些设备读成「没有面板」，面板开关随之失效；要回退请先把键名改回 `admin` / `adminUpdatedAt`，或让设备重新配对后再打开开关。
- v3.7.6 起状态与配置都只从「当前用户可信目录」读取：真实目录、非符号链接/联结、属于本用户（Unix 比对 euid）、group/other 不可写；状态文件本身也要是普通文件、非同主可写（Unix）。不满足就不用它，也不从那里导入设备。旧版曾把状态写到共享的系统临时目录 `<tmp>/dsh-remote-control/`，那里任何本地用户都能写，因此两个平台都不再读取、不合并也不删除——只在该位置留有状态的环境需要重新配对；Windows 的回退位置也从 `%TEMP%` 移到 `%LOCALAPPDATA%\dsh-remote-control`，同理需要重新配对。home 权限过宽（如 0775/0777）或不支持权限位的文件系统（exFAT、部分网络挂载）会被判为不可信，此时配置与状态改走 `.runtime` 或私有目录、状态可能无法落盘，`/status.warnings` 会给出 `state-not-saved`；把目录修为 `700` 后重启即可恢复。
- v1 不新增持久化结构或迁移元字段，`version` 恒为 1。
- 配置整份无效时不覆盖原文件，进入仅本机安全模式（不监听远程、不写配置/状态文件、不生成访问码；损坏原文另存为原样参考副本，副本路径只记内核 stderr 日志）并给出行列与配置文件路径（`configPath`）；修正文件后先点「重新读取」，若处于安全模式再点主按钮「重启并恢复」（仅重新读取不会重启恢复）。
- 带 UTF-8 BOM 的配置可直接读取；显式保存写无 BOM 并备份。
- 旧内核或旧 relay 下设置面板隐藏编辑控件并提示更新，不崩溃；旧功能照常。

## 升级步骤

1. 正常更新插件并重启 DSH（更新安装本身仍需重启 DSH）。
2. 升级前备份配置文件：默认 `~/.dsh/remote-control/config.json`（Windows `%USERPROFILE%\.dsh\remote-control\config.json`；设置了 `DSH_HOME` 时用该目录下的 `remote-control/`）；更早的版本在 home 根，文件名是 `remote-control-config.json`。
3. 打开「设置 → 远程控制」：无需修改配置；首次面板保存自动在 `backups/` 生成 `config-<YYYYMMDD-HHMMSS>.json`。
4. 手改文件后在面板点「应用更改」（不会自动重启）；出现影响类提示时确认后再应用。
5. 若面板提示内核版本较旧：更新插件并重启 DSH 后即可在面板编辑。

<a id="本版行为变化"></a>

## 行为变化记录（v3.7.1 起）

- **数据目录收敛（本版）**：配置、状态、`url.txt`、`keep-awake.json` 与 `backups/` 收进单一 base 目录——默认 `<DSH_HOME>/remote-control/`，home 不可用时是 `.runtime/` 或私有回退目录；`$DSH_HOME` 根不再新增散落文件。首次启动自动迁移：旧 `remote-control-config.json`、`remote-control-state.json`、`remote-control-keep-awake.json`、`remote-control-url.txt` 移进 base 并改为 `config.json`、`state.json`、`keep-awake.json`、`url.txt`，旧的 `.bak-*` / `.corrupt-*` / `.rejected-*` 移进 `backups/` 并改成 `config-<ts>.json`、`config.corrupt-<ts>.json`、`config.rejected-<ts>.json`。迁移前旧 config/state 的原字节复制到 `backups/pre-layout-<ts>/`，重复启动不再移动任何文件。访问码与已配对设备不受影响，不需要重新配对。
- **只读 home 的配置迁移（v3.7.1；文件名是历史写法）**：当 `$DSH_HOME` 对内核只读（受限令牌/沙箱启动）而写回退目录可写时，内核首次启动会把已存在的有效配置复制进可写数据目录并改用该副本。v3.7.1–v3.7.6 用的名字是 `DSH_REMOTE_DATA_DIR/.runtime/remote-control-config.json`，本版起是同一目录下的 `config.json`，备份与 `config.rejected-*` 都落在该 base 的 `backups/`。状态 `configPath` 显示实际路径，手改也要改该副本；home 原文件不改动，后续也不再被读取。home 配置整份无效时不复制，仍在只读 home 上进入安全模式以便修复原文件。已有的 `keepAwake` 只读覆盖会在迁移后自动写入副本并清除。
- 以前改配置后要重启 DSH；现在面板保存按字段生效分类处理：即时生效的字段保存后不重启、不断连；需重启内核的字段保存后自动应用（按需重启内核约 1 秒，不重启 DSH；远程连接与隧道短暂中断，已配对设备无需重配；切换「局域网访问」前确认框会告知远程服务重启、连接短暂中断，关闭后已配对局域网设备会断开但配对保留）。
- `enabled`、`upstream`、隧道参数为面板/API 只读，需手改后点「应用更改」才触发重启；字段级分类与默认值以 [CONFIG · 配置说明](CONFIG.md#配置说明) 为准。存在可信回滚缓存时失败自动恢复上次成功配置，否则保留拒绝副本且不改盘；恢复未完成时提示「远程服务当前不可用」，按面板提示点「重试恢复」或「运行诊断」并显示 `configPath`/`rejectedPath`。
- 访问码：默认仅局域网和 Tailscale 等非公网入口可用，`allowPublicAccessCode=true` 时公网入口也可用（风险较高、不建议）；关闭或更换后已配对设备不受影响；无可用局域网入口且未允许公网用码时访问码暂时没有可用入口。
- 调小 `deviceMaxAgeDays` 后超龄设备只在下一次内核启动时清理（本次保存若触发内核重启则立即移除），需要重新配对；应用前会先确认并显示提醒。
- 端口回退不改写 `config.port`；实际监听端口看面板/状态 `effectivePort`（`requestedPort`/`portFallback`）；外部防火墙、隧道与 `config.yml` 的 `service` 需指向实际端口。
- 示例隧道脚本优先读取内核注入的 `DSH_REMOTE_EFFECTIVE_PORT` 与 `DSH_REMOTE_CONFIG_PATH`；旧脚本只轮询 `config.port`，遇到端口回退可能连错端口：请更新脚本或把 `port` 固定为空闲端口。
- 界面与文案：入口默认标签改为「公网入口」（客户端保留旧标签兼容映射）；诊断弹窗改为按「全部通过 / 需注意 / 未通过 / 可选 / 未识别」分级汇总，核心存活但未监听（`running: false`）时只报「远程服务未运行」并跳过其余检查（核心进程不可达时接口返回 503 `rust-core-unavailable`）；配对页与错误页中英双语，按 `Accept-Language` q 值协商、未提供或非支持语言回退英文，错误页按钮按场景为「重新配对」或「重试」。
- `/doctor`：`status` 新增 `info`（可选提示，不计需注意），`ok` 仅表示无 `fail`；核心存活但未监听（`running: false`）时只返回 `remote.stopped`（核心进程不可达时接口返回 503 `rust-core-unavailable`），另含 `upstream.http` 与配对项 `accessCodeUsable`。

## 备份、恢复与回退

- `backups/config-<YYYYMMDD-HHMMSS>.json` 保留最近 5 份，仅作手动恢复；应用失败时被拒内容另存 `backups/config.rejected-<YYYYMMDD-HHMMSS>.json`。
- 手动恢复：完全退出 DSH → 备份当前 `config.json` → 用备份文件替换它 → 重启 DSH；配置与备份含访问码/脚本路径，请勿外传或提交 Git。
- 回退到数据目录收敛之前的版本：旧版只认 home 根上的 `remote-control-config.json` / `remote-control-state.json`，会当成全新安装、生成新访问码并要求重新配对。要保住设备，把 `backups/pre-layout-<ts>/` 里的两个文件按原字节复制回 home 根再启动旧版；快照里保留的就是旧文件名，不需要改名。有多份快照时选含 `remote-control-config.json` 的那份（只保留最新 5 份；迁移失败重试可能留下只含 state 的一份）。回滚期间新配对的设备会在再次升级时并入：内核把 home 根的旧状态文件当作状态来源之一合并，往返不丢设备。
- 只并入设备，不并入配置：回滚期间旧版写回 home 根的配置（含访问码）不会被再次升级采纳，base 里已有的那份配置才是生效值，旧字节另存为 `backups/config.legacy-<ts>.json` 供手动取用。要沿用回滚期间改过的访问码，请从该副本取出手动设置。
- 回退旧版插件前先备份：旧版可能忽略新字段，并可能在重写配置时丢失未知字段或写回自动探测的 `upstream`；回退后核对配置与入口。
- 备份/恢复、失败与只读/无效配置的操作细节统一见 [§4.1](README.md#41-修改配置的标准流程) 与 [FAQ](README.md#6-常见问题快速版)。

## 故障路由

- 配置无法解析（带 BOM 可直接读取）/只读/手改未生效：见 [§4.1](README.md#41-修改配置的标准流程) 与 [FAQ](README.md#6-常见问题快速版)。
- 应用失败且自动恢复未完成：按面板提示点「重试恢复」或「运行诊断」，并复制 `configPath`/`rejectedPath`；不要手动覆盖配置文件。
- 端口/防火墙/隧道问题：核对面板实际监听端口与各入口手册（[01](01-lan-wifi.md) / [02](02-tailscale-funnel.md) / [03](03-vps-ssh-nginx.md) / [04](04-cloudflare-tunnel.md)）。

## 给未来 Agent 的升级清单

1. 先读本文件与 [AGENTS · 文档规则](../AGENTS.md#文档规则)；确认用户操作系统与 DSH 形态，不要假设路径或端口。
2. 通过 `remote-control/url.txt` 或状态接口 `/status` 的 `configPath` 确认生效配置；通过状态接口确认 `configState`（`state` / `parseError` / `pendingFields` / `writable` / `safeMode`）；只读字段视图看 `GET /__remote_control__/config` 的 `readOnly`（字段与接口说明见 [CONFIG → 本机管理接口](CONFIG.md#本机管理接口)）。
3. 升级前备份；手改配置只合并字段、不整份覆盖，未知字段保留，旧别名读取兼容、写回迁移为规范字段，不把 `DSH_REMOTE_UPSTREAM` 的自动探测值写回文件。
4. 面板保存与手改应用按风险执行：先看影响类确认（LAN/端口/启停/公网码/有效期/关闭访问码）；手改后让用户在面板点「应用更改」。
5. 验证 `running`、`addresses`、`devices`、`configState` 与隧道状态；失败时保留备份与 `.rejected-*` 并给出回退/恢复步骤。
6. 不打印、回显或提交访问码、配对 token、设备 Cookie、私钥、隧道凭据；不写入真实域名/IP。
