# MilierX

MilierX 是数据库、SSH 终端、本地终端与 SFTP 文件管理工作台，以 dbx 源码为基础整合远程运维流程。

- 版本 0.1.4（Windows x64）
- 首版平台：Windows x64
- logo：复用 MilierDesk 当前品牌图标
- 上游基线：dbx 0.6.79，提交 c3fa98a719610b76d9e39b9eb498ee5723ae2b04

项目仓库：[hw10181913/MilierX](https://github.com/hw10181913/MilierX)；安装包与版本发布：[Releases](https://github.com/hw10181913/MilierX/releases)。仓库为私有，需要获得访问权限。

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

主机档案保存地址、用户名、分组、认证方式与密钥路径。密码和私钥口令仅用于本次连接，不写入主机档案。首次 SSH 连接使用主机指纹确认。

## 在线升级

从 0.1.2 开始，Windows 安装版和便携版可以在更新中心检查并下载 MilierX 的签名升级包，然后选择「重启并更新」。0.1.1 及更早版本需要先从私有 Releases 下载并手动升级一次。

首次使用时，打开「设置 → 更新 → 更新中心 → GitHub 更新授权」。在 GitHub 创建仅授权 `hw10181913/MilierX` 且拥有 `Contents: Read-only` 权限的细粒度令牌，然后在应用内保存。授权保存在 Windows 凭据管理器中，可在更新中心更换或移除。

更新日志和历史版本读取同一私有仓库的已发布记录，包含预览版。桌面版在未配置授权或无法连接 GitHub 时显示随安装包提供的历史记录。浏览器版通过 GitHub 发布页查看版本列表。

打包前可使用已授权的 GitHub CLI 运行 `python scripts/milierx-release-history.py`，刷新随包提供的历史记录。

维护者在生成 Windows NSIS 安装包后运行 `python scripts/milierx-package-update.py`，发布安装包、便携 ZIP 和各自的 `.sig`。签名私钥由 `TAURI_SIGNING_PRIVATE_KEY_PATH` 或 `TAURI_SIGNING_PRIVATE_KEY` 提供。发布标签与二进制版本一致，例如 `v0.1.2`。正式通道只接受正式版本，预览通道也会检查预发布版本。后续版本继续使用与当前程序内置公钥对应的私钥。

## 数据库驱动

测试、保存或打开连接前，会自动检查并按需下载对应 Agent、托管 Java、JDBC 插件及已注册产品的固定版本组件；已有可用组件直接复用，准备失败会阻止继续连接。通用 JDBC 的自定义 JAR 和厂商专有驱动仍需手动提供。下载成功不代表目标数据库已连接或查询通过。

## 主机与终端

在顶部切换“数据库工作台”和“主机与终端”。添加 SSH 主机后打开终端，同一会话右侧可浏览与传输文件。本地终端提供 PowerShell、CMD、WSL 入口。数据库已有 SSH 传输层可作为关联主机配置来源。

主机分组支持新建、重命名、删除与折叠，空分组也会保存；删除分组会把主机移到“默认分组”。主机表单可以选择或新建分组。搜索会展开命中的分组，清空搜索后恢复折叠状态。已结束的本地或 SSH 会话可在原标签重连。

工具栏随工作台切换为“新建主机”“新建终端”；右上角 AI、历史记录、SQL 库与设置等入口均可从主机页面打开。切换工作台会保留已打开的终端会话。

## 终端 AI Agent

打开本地或 SSH 会话，点击“AI Agent”或右上角 AI。先在 AI 设置中配置 API 模型；Codex、Claude Code 等外部 CLI Agent 可通过下述 MCP 接入。

AI 结合当前会话资料提出命令，每条命令需手动确认后发送。勾选“允许附带最近终端输出，并将执行结果交给 AI”才会自动分享输出，每次最多携带最近 12,000 个字符；也可逐次确认读取。单次请求最多进行 8 轮交互，支持停止与新对话。切换、隐藏或断开会话会使旧操作失效。

会话上下文不包含密码、私钥口令或密钥路径。终端输出是观察记录，不能据此保证命令已结束或获得准确退出码。

## 终端 MCP

1. 打开已连接会话，点击“MCP”，选择“允许 MCP 访问此会话”。授权默认关闭，关闭会话后失效。
2. 在“MCP 设置”启用桌面内置 HTTP 服务，设置允许的工具与访问级别。
3. 服务运行后点击“复制 HTTP 客户端配置”，粘贴到受信任的 MCP 客户端。配置包含访问令牌，无需另装上游 MCP 程序。

提供 `milierx_terminal_list`、`milierx_terminal_read`、`milierx_terminal_send` 和 `milierx_sftp_list`。只向客户端暴露已授权会话，输出读取从授权后开始；每次发送命令均需桌面单独确认，不能记住或自动批准。全局 MCP 开关、工具白名单和访问级别同时生效。

本轮已完成分组、工具栏、AI、HTTP MCP、SSH/SFTP 和 SQLite 的隔离桌面验收。AI 使用本机响应夹具，外部模型与生产数据库兼容性仍需对应环境验证。RDP/VNC、高级隧道与跳板、XTerminal 配置导入及断点续传仍属于后续阶段。

## 已知问题与来源

用户报告的 Oracle `ORA-12514`（服务名未注册）及备用描述符 `ORA-12505`（SID 未识别）连接问题仍未解决，尚无目标服务端的成功连接验收；本轮主机与终端升级不包含对此问题的修复声明。

MilierX 基于 [t8y2/dbx](https://github.com/t8y2/dbx) 开发，上游介绍见 [README.dbx-upstream.md](README.dbx-upstream.md)，来源与许可信息保存在 [NOTICE](NOTICE) 和 [LICENSE](LICENSE)。
