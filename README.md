# MilierX

MilierX 是数据库、SSH 终端、本地终端与 SFTP 文件管理工作台，以 dbx 源码为基础整合远程运维流程。

- 版本：0.1.0（开发版）
- 首版平台：Windows x64
- logo：使用 MilierDesk 同款品牌图标
- 上游基线：dbx 0.6.79，提交 c3fa98a719610b76d9e39b9eb498ee5723ae2b04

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

构建说明和验收记录见 `docs/milierx-development.md`。原始上游介绍保存在 `README.dbx-upstream.md`。

## 产品身份与数据

应用名 MilierX，标识 `com.milier.milierx`。桌面数据位于独立应用目录；可通过 `MILIERX_DATA_DIR` 指定自定义目录。便携模式标记为 `portable.milierx`。

主机档案只保存地址、用户名、分组和认证方式。密码和私钥口令仅用于本次连接，不写入主机档案。首次 SSH 连接使用主机指纹确认。

MilierX 已关闭 dbx 上游应用更新通道；独立签名更新服务就绪前使用 MilierX 安装包升级。数据库驱动、插件和 MCP 等原有扩展保留其内部协议与包名。

## 首版工作流程

在顶部切换“数据库工作台”和“主机与终端”。添加 SSH 主机后打开终端，同一会话右侧可浏览与传输文件。本地终端提供 PowerShell、CMD、WSL 入口。数据库已有 SSH 传输层可作为关联主机配置来源。

RDP/VNC、高级运维、XTerminal 配置导入及终端 AI/MCP 扩展属于后续阶段，未在首版宣称完成。


## 数据库驱动自动下载

测试或连接数据库时自动检查所选驱动，按需安装缺少的 Agent、JDBC 插件及托管 Java 运行环境。已经安装且可用的驱动直接复用，下载失败可以重新测试或连接。驱动管理保留手动安装、升级和离线导入入口。

通用 JDBC 自定义 JAR、JDBCX 自选版本及没有公开下载来源的厂商驱动仍需手动指定。Agent 下载支持取消；Java/JDBC 准备阶段显示进度，暂不支持取消。

## 下载与验证

本仓库的 Releases 提供 Windows x64 安装包、便携 ZIP 和 SHA-256 清单。当前 0.1.0 是未签名的开发验收版，采用生产前端与 Rust 调试构建。便携版保留 `portable.milierx`，数据、驱动与托管 Java 存在应用同目录的 `data/`。

已通过完整 TypeScript/Vue 类型检查、前端生产构建、Windows 原生构建及本次驱动功能的 86 项定向测试。真实桌面验证了 CnosDB 驱动自动下载与复用、JDBC 插件和托管 Java 的安装。此验证不代表所有数据库均已完成真实连接和查询验收。

## 已知问题

- 用户反馈 Oracle 测试连接出现 `ORA-12514`，备用连接描述符出现 `ORA-12505`，尚未完成环境复核。需要核对监听器实际注册的服务名与 SID；当前发布不宣称已修复该问题。
- MySQL、PostgreSQL、Redis 等外部数据库，以及不同 Oracle/SSH 服务端的兼容性仍需在具体环境验证。
- RDP/VNC、断点续传和 XTerminal 配置迁移尚未实现。

## 来源与发布方式

数据库核心基于 [t8y2/dbx](https://github.com/t8y2/dbx) 的 `0.6.79` 基线；保留原有许可证及来源说明。产品名和版本为 MilierX 0.1.0，驱动与插件兼容判断使用上游协议基线 0.6.79。

本仓库首次发布使用源码快照，基线提交为 `c3fa98a719610b76d9e39b9eb498ee5723ae2b04`。上游自动化工作流归档于 `docs/upstream-workflows/`，不会自动发布到上游的 npm、容器或镜像服务。本机专用 Cargo TLS 桥及固定路径编译辅助脚本不包含在此快照中；常规构建使用本文中的 pnpm/Tauri 命令。
