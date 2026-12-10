# MilierX 开发与验证

基线：dbx 0.6.79，提交 `c3fa98a719610b76d9e39b9eb498ee5723ae2b04`。MilierX 开发版本从 0.1.0 开始。

## 工程组织

- `apps/desktop/src/components/remote`：主机目录、终端与 SFTP 面板。
- `apps/desktop/src/lib/remote`：主机配置校验、会话协议、字节传输与测试。
- `src-tauri/src/commands/remote_workspace.rs`：PTY、SSH、SFTP、传输及窗口会话生命周期。
- 现有数据库核心、AI、MCP 与插件内部协议沿用原有结构，避免无差别替换标识。

## 构建

常规环境使用 `pnpm install --frozen-lockfile`、`pnpm dev:milierx`、`pnpm build:milierx`。需安装 Rust、Visual Studio C++、Windows SDK、WebView2；OpenSSL 源码构建需要完整的 Windows Perl。

首版构建使用 `sqlite-bundled,os-keyring` 功能组合，保留数据库核心、已有 MQ 和 MCP 编译依赖；可选 DuckDB sidecar、DynamoDB、SQLite 多密码扩展及额外系统字体功能未设为此构建默认项。相关功能需补齐驱动后单独验证。

推荐 Rust 1.91 或更新的稳定版，并准备 VS2022 C++ Build Tools、Windows SDK、CMake、libclang 和完整 Windows Perl。原始开发机器使用的固定目录编译辅助脚本不包含在此源码快照中；请使用标准 Rust/Tauri 工具链和本项目的 pnpm 构建命令。

## 数据隔离

MilierX 标识为 `com.milier.milierx`。数据目录由 Tauri 独立标识派生；自定义目录使用 `MILIERX_DATA_DIR`；便携标记使用 `portable.milierx`。系统凭据命名空间和加密密钥默认目录独立。原有数据库文件内部名称和格式保留兼容性。

便携或自定义目录模式下，WebView 数据及应用日志也位于该目录内。启动恢复标记与兼容性记录使用 MilierX 独立命名空间。

SSH 主机档案只持久化地址、用户名、分组、认证方式与密钥路径，不保存密码或私钥口令。SSH 使用原有主机指纹确认及认证实现；会话只接受创建窗口的操作，关闭、页面重载及应用退出会清理资源。

## 文件传输

后端流式传输文件，不经过前端内存搬运。先创建本任务专属临时文件，完成后提交；取消或失败只清理本任务已创建的临时文件。上传覆盖要求服务端支持 POSIX rename，不能安全覆盖时显示原因。删除目录仅支持空目录。断点续传尚未实现。

## 验证范围

类型检查、前端构建、主机配置/二进制协议/生命周期测试、深链解析测试、Rust 检查和真实会话验证分别记录；构建成功不等于数据库及协议全量兼容。最终运行结果以本次交付记录为准。

后续阶段：RDP/VNC、高级隧道与跳板、配置迁移、终端 AI/MCP、独立签名更新。首版未宣称这些新增能力已经完成。

## 构建兼容补丁

上游 `AtomicU64::try_update` 在本机 Rust 1.91 仍不稳定；改为等价的稳定 `fetch_update`，保留原有原子比较更新与饱和递减语义。

## 已执行的前端检查

- TypeScript/Vue 类型检查通过。
- Vite 生产构建通过；上游大型模块分包警告保留。
- 9 个定向测试文件、101 项测试通过，覆盖主机档案秘密剔除、损坏数据、字节往返、终端监听/取消/退出竞态及 MilierX/旧深链兼容。
- 界面布局已通过隔离浏览器预览检查。该检查使用测试响应，仅用于界面布局，不作为数据库或远程协议功能验收。

- 原生 `cargo check -p milierx --no-default-features --features sqlite-bundled,os-keyring` 已通过（Rust 1.91.0）。

## 原生运行验证（2026-12-10）

使用项目目录内新建的数据、WebView 配置、随机密钥及回环 SSH/SFTP 服务，没有读取原软件的连接凭据。

- 原生 Windows x64 可执行程序构建成功，真实 WebView2 界面可启动。
- PowerShell 真实 PTY：中文字节、交互命令、尺寸调整、自然退出及重复关闭通过。
- SSH 回环服务：密码、RSA 私钥、指纹确认及错误密码拒绝通过。
- SFTP：中文目录项、1 MiB 文件上传下载、SHA-256 一致性、目录创建、重命名、文件与空目录删除通过。
- SQLite：通过原生连接及查询接口执行 `SELECT 42, '中文'` 成功。
- xterm 桌面界面：输入 PowerShell 命令并显示输出已目视核对。
- 最终构建复验通过：上传取消及临时文件清理、拒绝覆盖、已记住的 SSH 指纹变化提示及拒绝连接、工作区保存。测试结果保存在 `.cache/milierx-smoke-result.json`，命令输出见 `.cache/milierx-native-smoke.log`。
- 桌面真实 SSH 表单、终端/SFTP 面板及主机配置不保存密码通过；便携副本无需环境变量直接启动，数据库及 WebView 缓存均在同目录 `data/` 内，已核对。
- 另有 15 项配置隔离测试和 16 项工作区/工具栏测试通过；后者与先前 101 项测试中有重叠，不累加为独立测试总数。

Rust 单元测试尝试因编译器内存不足未完成，不能计为通过。最终原生构建、前端构建和类型检查已通过；构建日志保存在 `.cache/cargo-build-final-passed.log`、`.cache/frontend-build.log` 和 `.cache/typecheck.log`。

本机未提供独立 MySQL、PostgreSQL、Redis 及生产 SSH 服务，因此上述数据库的真实连接、SSH Agent、MFA、不同 SSH 服务端及全屏应用尚未验收。CMD/WSL 提供入口，WSL 需系统已安装发行版。RDP/VNC、断点续传及 XTerminal 配置迁移尚未实现。

当前交付采用调试配置和生产前端资源，用于首版验收；尚未进行 release 优化、代码签名及自动更新服务发布。已有可选驱动仍需按实际环境补齐，不能将界面入口等同于全量协议兼容。

NSIS 安装包已生成，安装器版本资源显示 MilierX 0.1.0。当前自动更新已关闭。没有在用户系统执行安装和卸载。

## 关于页调整（2026-12-10）

按用户截图移除关于页中的 QQ 群、Discord、微信交流群、飞书群、dbx 上游源码和 dbx 数据库文档六张链接卡片，同时删除指向下方上游链接的说明。MilierX 介绍、支持信息、设置导入导出及调试日志继续保留。

本次前端生产构建、原生构建及真实桌面页面检查通过。验证截图为 `.cache/milierx-about-clean.png`，验证记录为 `.cache/about-verification.json`。

## 数据库驱动自动准备（2026-12-10）

测试连接、新建/编辑保存和已保存连接打开前，会按数据库及驱动模式检查本地组件。原生内置驱动直接复用；缺少的 Agent、所需托管 Java 运行环境、JDBC 插件与已注册 JDBC 产品的固定版本组件按需下载。通用 JDBC 自定义 JAR 与厂商专有驱动继续使用用户指定的文件。

自动下载复用上游平台选择、SHA-256 校验、缓存、重试与暂存安装机制。可用驱动不自动升级，同一驱动的并发准备合并，下载失败不继续保存或连接；重新测试/连接可以重试。Agent 下载支持取消，Java/JDBC 准备阶段显示进度但暂不提供取消。

产品版本保持 MilierX 0.1.0，驱动/插件协议兼容基线明确使用 dbx 0.6.79。便携版的驱动与托管 Java 位于自身 `data/agents/`，JDBC 插件及 JAR 位于 `data/plugins/`；系统/自定义 Java 配置优先保留。

网络检查已验证注册中心可用与 CnosDB Windows x64 驱动包 SHA-256 一致。具体数据库的服务端连接兼容性仍按实际环境验证，不以下载成功代替真实数据库功能验收。

本次自动下载定向测试 7 个文件、86 项通过，覆盖安装等待、失败阻止、取消竞态、特殊驱动映射及已安装复用。完整 TypeScript/Vue 类型检查与生产前端构建通过。真实桌面已验证 CnosDB 首次自动下载、再次连接无下载复用、JDBC 插件 0.1.58 安装及托管 Java 21.0.12 准备。记录保存在 `.cache/automatic-driver-native-verification.json`，下载界面截图为 `.cache/milierx-driver-auto-download.png`。CnosDB 使用故意不可达的回环端口，仅验收驱动准备，未宣称真实查询通过。


## 发布时已知问题

Oracle 测试连接反馈 `ORA-12514`，备用描述符反馈 `ORA-12505`。监听器注册的服务名/SID 与连接配置仍待复核，尚未宣称修复或通过真实 Oracle 验收。此发布为开发验收版本。
