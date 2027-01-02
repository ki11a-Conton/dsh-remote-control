# dsh-remote-control

从另一台设备（手机、平板或另一台电脑）的浏览器远程使用 **DSH**。
本插件在这台电脑上运行一个 Rust 反向代理（`dsh-remote-core`），把 DSH 网页端原样带到另一台设备的浏览器。
扫码配对后即可看会话、发消息、点审批、看终端输出。
插件自托管、不需要账号；跨网络时只经过你自己配置的入口。

> English: A self-hosted web remote for DSH. The plugin runs a local Rust reverse proxy on the computer hosting DSH, and another device's browser uses the DSH web UI through it with pairing tokens and device cookies. No cloud relay or account; public access only via tunnels or reverse proxies you configure. The documentation below is in Chinese.

## 用户文档

- **[部署总览](docs/README.md)**：选入口、通用安装/配对/安全规则、给 AI Agent 的部署规范、快速排查。
- **[升级与迁移](docs/UPGRADING.md)**：兼容承诺、备份/恢复/回退与升级清单。
- [配置与状态参考](docs/CONFIG.md)：配置字段与默认值、状态文件、重置、本机管理接口。
- 入口手册：[01 · 局域网](docs/01-lan-wifi.md) · [02 · Tailscale Funnel](docs/02-tailscale-funnel.md) · [03 · 自建 VPS + SSH 隧道 + nginx](docs/03-vps-ssh-nginx.md) · [04 · Cloudflare Tunnel](docs/04-cloudflare-tunnel.md)
- [参与开发](CONTRIBUTING.md)：环境、构建、测试、模块导航与安全报告。

## 30 秒上手

1. 下载 [Releases](https://github.com/ki11a-Conton/dsh-remote-control/releases) 最新源码包（含 Windows x64 与 Linux x64 预编译内核），解压到固定目录；或 `git clone` 本仓库。
2. 在仓库根目录运行 `npm install --omit=dev`。
3. 在 DSH 设置 → 插件里安装本仓库根目录（Linux：`dsh plugin --profile web add <仓库路径>`），然后完全退出并重启 DSH。
4. 在这台电脑打开 **设置 → 远程控制**，确认「局域网访问」已开启，用另一台设备（与电脑同一局域网）扫描面板上的局域网入口二维码（如「局域网 · WLAN」）；扫不了就在另一台设备的浏览器打开面板上的局域网地址，输入访问码。
5. 进入 DSH 后把地址加入书签；要出门用，按部署总览选择并配置一个公网入口，再扫该入口的二维码。

> 公网入口不能直接打开根网址，必须先扫面板上对应入口的二维码/一次性链接；每个入口单独配对。
> 规则见[部署总览 · 配对规则](docs/README.md#3-所有入口共用二维码链接与配对规则)。

## 功能

- **另一台设备就是 DSH 网页端**：在手机、平板或另一台电脑的浏览器里获得与本机网页端一致的能力，不需要安装 App。
- **自托管**：应用、配对、鉴权、代理都在本机完成；数据是否离开电脑只取决于你配置的入口，无云中继、无账号。
- **安全配对**：一次性高熵配对 token 放在 URL fragment 中，配对成功后颁发设备 Cookie 并立即轮换 token；公网入口默认只接受一次性二维码/链接，不接受访问码。
- **四种入口可同时启用**：局域网、Tailscale Funnel、自建 VPS + SSH 反向隧道 + nginx、Cloudflare Tunnel；由插件托管的隧道监督脚本随内核启停。
- **设备与配置管理**：设置面板可查看/移除已配对设备、刷新二维码、切换保持唤醒、编辑常用配置，随 DSH 语言实时切换中英文；每台设备一个「面板」开关，打开后可在另一台设备上直接使用同一面板（更换访问码、修改配置）。配对页与错误页中英双语，本机管理页目前为中文。
- **远程体验**：DSH 重启或升级后登录失效时自动换新票并跳回应用；「添加工作区」使用插件自带的目录浏览器；PDF 放大按浏览器真实画布上限渲染。
- **运行诊断与保持唤醒**：面板「运行诊断」按全部通过/需注意/未通过/可选/未识别分级汇总 DSH 网页服务、局域网、配对、隧道、公网入口与保持唤醒；Windows 上可选「保持电脑唤醒」（默认关闭，只防闲置睡眠）。

## 环境要求

- **电脑**：Windows 10/11 x64，或 Linux x64（glibc ≥ 2.31）；仓库随附两个平台的预编译内核，正常使用不需要 Rust 工具链。
- **DSH**：正在运行并带插件管理器与网页端，兼容 DSH 0.2.x / 0.3.x / 0.4.x 插件接口；DSH 关闭后另一台设备的访问入口随之停止。
- **Node.js ≥ 22 与 npm**：安装插件依赖时执行一次 `npm install --omit=dev`；Node 版本需满足所装 DSH 的要求。
- **另一台设备**：手机、平板或另一台电脑的现代浏览器（Safari / Chrome），不需要安装 App。
- **可选 PowerShell 7**：仅 Windows 上使用自建服务器或 Cloudflare Tunnel 的隧道监督脚本时需要。
- 完整准备清单见[部署总览 · 准备](docs/README.md#21-准备)，兼容性设计见[架构说明 · DSH 版本兼容性](docs/ARCHITECTURE.md#dsh-版本兼容性)。

## 配置说明

配置字段与默认值、生效方式、状态与生成文件、重置步骤统一见 [配置与状态参考](docs/CONFIG.md#配置说明)。
部署与修改配置的标准操作流程见[部署总览 · 修改配置的标准流程](docs/README.md#41-修改配置的标准流程)。

## 管理接口

本机可直接访问的管理路由（其中一部分也对打开「面板」的远程设备开放）、返回结构与字段语义见 [配置与状态参考 · 本机管理接口](docs/CONFIG.md#本机管理接口)。
`status` 输出含访问码与一次性配对链接，不要发到公开场合。

## 安全与边界

- **无云中继、无账号**：数据是否离开电脑只取决于你配置的入口。
- **公网入口必须 HTTPS**，默认只接受一次性二维码 token；不要把明文端口直接映射到公网。
- **设备默认获得本机网页端的全部能力**：配对后另一台设备就能看会话、发消息、审批、看终端输出；「面板」开关打开的设备还能在另一台设备上使用同一块管理面板，包括更换访问码与修改配置。面板不是安全边界（见[安全默认值](docs/README.md#42-安全默认值通用规则)）；本机始终有面板，不会因为收回远程设备的开关而锁死。只配对自己的设备，丢失时在面板移除。
- 完整通用规则见[部署总览 · 安全默认值](docs/README.md#42-安全默认值通用规则)，信任边界与实现不变量见[架构说明](docs/ARCHITECTURE.md)。

## 已知限制

- 仅支持 Windows x64 与 Linux x64；macOS 未实测，其它架构需自行从源码构建。
- 上游按本机 `http://` 设计，不接远程 HTTPS 上游；面向单用户个人使用，不面向多用户高并发托管。
- Tailscale Funnel 与 Cloudflare Token 服务不由插件托管，连通性需在服务商侧单独确认。
- 「保持电脑唤醒」仅支持 Windows：只防闲置睡眠，不拦截主动睡眠、合盖、低电量或电池供电场景；主动睡眠或合盖唤醒后需在面板把开关关一下再开（或重启 DSH）。
- 未发布 npm 包，也没有自动更新机制；升级请拉取最新代码并重启 DSH。
- 缓冲、并发、隧道状态字段等完整限制与设计取舍见[架构说明](docs/ARCHITECTURE.md)；逐步升级与回退见[升级与迁移](docs/UPGRADING.md)。

## 参与开发

构建、测试与贡献流程见 [CONTRIBUTING.md](CONTRIBUTING.md)。
维护者文档地图见 [AGENTS.md](AGENTS.md)。

## 许可证

MIT，见 [LICENSE](LICENSE)。安全问题请走 GitHub Security Advisory 私下报告。
