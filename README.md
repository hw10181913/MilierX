# MilierX

MilierX 是数据库、SSH 终端、本地终端与 SFTP 文件管理工作台，以 dbx 源码为基础整合远程运维流程。

- 版本 0.1.9（Windows x64）
- 首版平台：Windows x64
- logo：复用 MilierDesk 当前品牌图标
- 上游基线：dbx 0.6.79，提交 c3fa98a719610b76d9e39b9eb498ee5723ae2b04

项目仓库：[hw10181913/MilierX](https://github.com/hw10181913/MilierX)。Windows 安装包和便携版可在 [GitHub Releases](https://github.com/hw10181913/MilierX/releases) 下载。

Windows x64 版自 0.1.7 起内置 Visual C++ 运行库。如果旧版启动时提示缺少 `VCRUNTIME140.dll`，可下载新版覆盖安装，或安装[微软官方 Visual C++ x64 运行库](https://aka.ms/vs/17/release/vc_redist.x64.exe)。

## 开发

需要 Node.js 22.13+、pnpm 10.34.7、Rust 1.88+（实际依赖可能要求更高版本）、Visual Studio C++ Build Tools 和 WebView2。

```powershell
pnpm install --frozen-lockfile
pnpm dev:milierx
```

前端预览：`pnpm dev`。浏览器预览能查看数据库界面及主机配置，终端和 SFTP 需要桌面版。

```powershell
pnpm typecheck
pnpm build:milierx
```

构建说明见 [开发与验证](docs/milierx-development.md)，本轮自动化回归、真实桌面验收及验证边界见 [0.1.1 测试报告](docs/milierx-test-report-0.1.1.md)。原始上游介绍保存在 [上游 README](README.dbx-upstream.md)。

## 产品身份与数据

应用名 MilierX，标识 `com.milier.milierx`。桌面数据位于独立应用目录；可通过 `MILIERX_DATA_DIR` 指定自定义目录。便携模式标记为 `portable.milierx`。

主机档案保存地址、用户名、分组、认证方式与密钥路径。Windows 桌面版可选择将 SSH 密码和私钥口令保存在系统凭据管理器中，并在主机配置里移除或替换。首次 SSH 连接使用主机指纹确认。

## Nextcloud 账号同步

在桌面端打开「设置 → 同步 → Nextcloud」，填写 Nextcloud 的 HTTPS 站点地址和用户 ID。站点部署在子目录时保留该目录。到 Nextcloud 的「个人设置 → 安全」创建应用密码，回到 MilierX 验证并绑定。每台设备可使用独立的应用密码。

首次使用时，从主设备上传配置。其他设备绑定同一个 Nextcloud 账号后，选择「查看云端快照」并确认恢复。快照保存在该账号的 `MilierX/sync/snapshot.json`。恢复会应用云端的数据库连接、SQL 库和设置，并按标识合并主机和分组。如果另一台设备已更新快照，本机上传会停止，直到先恢复最新快照。

应用密码加密保存在本机。Nextcloud 快照包含用于连接的地址等配置，登录凭据、SSH 私钥路径和业务数据留在本机。需要私钥的主机在另一台设备上连接前，请重新指定该设备的私钥路径。

## 在线升级

从 0.1.2 开始，Windows 安装版和便携版可以在更新中心检查并下载 MilierX 的签名升级包，然后选择「重启并更新」。0.1.1 及更早版本需要先从 GitHub Releases 下载并手动升级一次。

从 0.1.5 开始，更新中心可直接检查和下载公开的 GitHub Release。旧版本可从 GitHub Releases 手动安装最新版。

更新日志和历史版本读取 MilierX 的已发布记录，包含预览版。桌面版无法连接 GitHub 时显示随安装包提供的历史记录。浏览器版通过 GitHub 发布页查看版本列表。

打包前可使用已授权的 GitHub CLI 运行 `python scripts/milierx-release-history.py`，刷新随包提供的历史记录。

## 发布新版本

在用于发版的 Windows x64 检出目录更新 `package.json`、`src-tauri/Cargo.toml`、`Cargo.lock` 和 `src-tauri/tauri.conf.json` 中的 MilierX 版本，提交到本地 `main`。安装项目依赖及 Python 的 `cryptography`，使用具有本仓库写权限的 GitHub CLI 登录，并设置现有升级签名密钥及密码。密钥通过 `TAURI_SIGNING_PRIVATE_KEY_PATH` 或 `TAURI_SIGNING_PRIVATE_KEY` 提供，密码通过 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` 提供。

```powershell
corepack pnpm install --frozen-lockfile
python scripts/milierx-release.py --notes C:\path\release-notes.md
```

发版命令构建、签名并核验安装包和便携包，将当前提交推送到 GitHub，再上传 GitHub Release 草稿。核对五个附件的大小和 SHA-256 后，发布为正式版，应用更新中心即可检查。若上传中断，在同一源码提交运行原命令并追加 `--assets-dir deliverables/MilierX-<版本>`，复用本次已验证的产物。

## 数据库驱动

测试、保存或打开连接前，会自动检查并按需下载对应 Agent、托管 Java、JDBC 插件及已注册产品的固定版本组件；已有可用组件直接复用，准备失败会阻止继续连接。通用 JDBC 的自定义 JAR 和厂商专有驱动仍需手动提供。下载成功不代表目标数据库已连接或查询通过。

## 终端工作台

在顶部主菜单切换「数据库工作台」和「终端工作台」。终端使用自己的主机、分组和会话。添加 SSH 主机后打开终端，同一会话右侧可浏览与传输文件。本地终端提供 PowerShell、CMD、WSL 入口。

在「终端工作台 → 添加主机 → 连接协议」选择连接类型。主机地址和端口分别填写，配置可加入分组。

- 「测试连接」在保存前检查当前配置。SSH 校验主机指纹并验证登录身份。Telnet、RDP 和 VNC 检查端口是否可达，登录在实际连接时完成。
- 「导入会话」支持 Xshell `.xsh`、Windows 远程桌面 `.rdp` 和 XTerminal 文本 / JSON。XTerminal 可从连接列表使用「复制到剪贴板」，再粘贴或选择文件。预览后确认导入到指定分组。Windows 桌面版将 XTerminal 文本或 JSON 中的 SSH 登录密码保存到系统凭据管理器，可在主机配置中点击「查看密码」，连接时可以直接使用。此前导入过的同组会话可通过重新导入补充缺失的密码。XTerminal 加密备份可先在 XTerminal 恢复，再导出会话。私钥、跳板配置和启动脚本留在源文件。
- 「终端配色」可选 MilierX 深色、Nord 或浅色，也可自定义背景、文字、光标、选区和 16 个 ANSI 颜色。保存后立即应用到本机的内置终端。

| 协议 | 默认端口 | 连接方式 |
| --- | --- | --- |
| SSH | 22 | 内置终端、SFTP 和 Linux 系统监控 |
| RDP | 3389 | 打开 Windows 自带的远程桌面客户端，在客户端窗口登录 |
| Telnet | 23 | 在内置 UTF-8 终端连接，按服务器提示登录，仅用于可信网络 |
| VNC | 5900 | 打开已安装的 [TigerVNC Viewer](https://tigervnc.org/) 或 [TightVNC Viewer](https://www.tightvnc.com/download.php)，需将客户端装到 Windows 默认程序目录 |

SSH 支持密码、私钥、私钥＋密码、SSH Agent、键盘交互和无凭据认证。服务器通过键盘交互要求验证码时，MilierX 会弹出验证窗口，验证码仅用于当前验证。

连接 Linux 主机后，点终端右上方的「系统监控」，可查看系统与运行时间、CPU 核心负载、内存、网络流量和磁盘读写及容量。指标通过当前 SSH 连接采集，无需安装代理。面板约每两秒刷新，切换会话时暂停，点「停止监控」即可关闭。

主机分组支持新建、重命名、删除与折叠，空分组也会保存；删除分组会把主机移到“默认分组”。主机表单可以选择或新建分组。搜索会展开命中的分组，清空搜索后恢复折叠状态。已结束的本地或 SSH 会话可在原标签重连。

第一行切换工作台，第二行显示当前工作台的操作。终端工作台提供「新建主机」和「新建终端」，在会话栏可以打开 AI Agent 或 MCP。查询历史、SQL 库和驱动管理从数据库工作台进入。切换工作台会保留已打开的数据库页签和终端会话。

## 终端 AI Agent

打开本地或 SSH 会话，点击“AI Agent”或右上角 AI。先在 AI 设置中配置 API 模型；Codex、Claude Code 等外部 CLI Agent 可通过下述 MCP 接入。

AI 结合当前会话资料提出命令，每条命令需手动确认后发送。勾选“允许附带最近终端输出，并将执行结果交给 AI”才会自动分享输出，每次最多携带最近 12,000 个字符；也可逐次确认读取。单次请求最多进行 8 轮交互，支持停止与新对话。切换、隐藏或断开会话会使旧操作失效。

会话上下文不包含密码、私钥口令或密钥路径。终端输出是观察记录，不能据此保证命令已结束或获得准确退出码。

## 终端 MCP

1. 打开已连接会话，点击“MCP”，选择“允许 MCP 访问此会话”。授权默认关闭，关闭会话后失效。
2. 在“MCP 设置”启用桌面内置 HTTP 服务，设置允许的工具与访问级别。
3. 服务运行后点击“复制 HTTP 客户端配置”，粘贴到受信任的 MCP 客户端。配置包含访问令牌，无需另装上游 MCP 程序。

提供 `milierx_terminal_list`、`milierx_terminal_read`、`milierx_terminal_send` 和 `milierx_sftp_list`。只向客户端暴露已授权会话，输出读取从授权后开始；每次发送命令均需桌面单独确认，不能记住或自动批准。全局 MCP 开关、工具白名单和访问级别同时生效。

本轮已完成分组、工具栏、AI、HTTP MCP、SSH/SFTP 和 SQLite 的隔离桌面验收。AI 使用本机响应夹具，外部模型与生产数据库兼容性仍需对应环境验证。高级隧道与跳板、断点续传仍属于后续阶段。

## 已知问题与来源

用户报告的 Oracle `ORA-12514`（服务名未注册）及备用描述符 `ORA-12505`（SID 未识别）连接问题仍未解决，尚无目标服务端的成功连接验收；本轮主机与终端升级不包含对此问题的修复声明。

MilierX 基于 [t8y2/dbx](https://github.com/t8y2/dbx) 开发，上游介绍见 [README.dbx-upstream.md](README.dbx-upstream.md)，项目源码沿用 [Apache License 2.0](LICENSE)，上游贡献与随附材料的许可声明见 [NOTICE](NOTICE)。
