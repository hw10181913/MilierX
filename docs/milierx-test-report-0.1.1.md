# MilierX 0.1.1 测试报告

报告日期：2026-12-11。范围：Windows x64 开发验收版的源码回归、本机桌面与交付文件验证；发布入口见 [v0.1.1-dev.20261211](https://github.com/hw10181913/MilierX/releases/tag/v0.1.1-dev.20261211)。

本轮针对“主机与终端”分组失效、工具栏操作不可见，以及终端 AI Agent / MCP 接入进行开发和回归。项目源码版本为 `0.1.1`，Windows x64 应用标识为 `com.milier.milierx`，上游兼容基线为 dbx 0.6.79。

**主机、终端、AI 和 MCP 定向测试通过，首轮全前端的 34 个失败文件最终集中复测 1,017 项全部通过，五份最终原生验收记录齐全。** 本轮还完成 SQLite 增删改查与事务回滚、便携数据目录启动和安装器品牌检查。用户报告的 Oracle `ORA-12514` / `ORA-12505` 连接问题仍未获得成功连接验证。

## 1. 结果总览

| 检查阶段 | 已记录结果 | 证据与说明 |
| --- | --- | --- |
| 首轮全前端测试 | **2,491 个文件：2,456 通过、34 失败、1 跳过；36,360 项：36,117 通过、241 失败、2 跳过** | `.cache/milierx-full-frontend-tests.log` 与同名 JSON；另记录 1 个未捕获错误，首轮不是通过结果 |
| 首轮 34 个失败文件集中复测 | **33 个文件通过、1 个失败；1,017 项中 1,013 通过、4 失败** | `.cache/milierx-full-failed-retest.log` / `.json`；剩余为连接编辑表单 TDengine 端口的异步保存断言 |
| 剩余编辑表单单文件复测 | **7 项全部通过** | `.cache/connection-edit-fields-review-after.json`；含前述 4 个失败用例，其他空白处理用例同时保留 |
| 最终 34 个失败文件集中复测 | **34 个文件、1,017 项全部通过；无跳过，未报告未捕获错误** | `.cache/milierx-full-failed-retest-final.log` / `.json`；耗时 258.91 秒，是失败文件集中复测，并非第二次全量执行 |
| 最终主机 / 终端 / AI / MCP 定向前端测试 | **11 个文件、150 项通过** | `.cache/remote-upgrade-final-focused-tests.log` / `.json` |
| Rust MCP 全套单元测试 | **297 项通过，0 失败、0 忽略** | `.cache/remote-upgrade-mcp-all-unit-tests.log` 的最新完成记录 |
| 原生应用 remote_ 单元测试 | **20 项通过，0 失败、0 忽略** | `.cache/remote-native-unit-run/results.log`；测试程序缺少 Windows Common-Controls v6 清单，独立测试副本嵌入正式清单后运行，原产物与产品源码未改 |
| TypeScript / Vue 类型检查 | **通过** | 最终检查退出成功；`.cache/remote-upgrade-typecheck.log` 无诊断输出 |
| Vite 生产前端构建 | **通过** | `.cache/remote-upgrade-frontend-build.log`；仍有大型分包及动态 / 静态导入提示 |
| 全局前端静态检查 | **退出码 0，52 条警告** | `.cache/remote-upgrade-lint.log`；不能写成“零告警” |
| 原生 Windows 程序 | **最终构建通过，五份隔离原生验收通过** | `.cache/remote-upgrade-native-build.log`，构建 6 分 17 秒；分组、工具栏、AI、MCP、核心会话最终结果见第 5 节 |
| 便携模式 | **真实启动、数据写入自身目录及退出通过** | `.cache/portable-011-verification.json`；使用独立副本，未访问用户生产数据 |

统计口径：首轮全量规模以 Vitest 终端汇总为准。JSON 中纯跳过文件可能被标为 `passed`，不能据其直接宣称“2,491 文件全通过”。失败文件复测和定向回归与首轮有重叠，不能相加为独立测试总数；本报告也不把不同轮次结果合成为一次新的全量执行。

## 2. 测试环境与方法

- 本机 Windows x64，真实 WebView2 桌面界面；开发工具链包含 Node.js、Vue / TypeScript、Vitest 4.1.12、Rust 1.91.0 和 Visual Studio C++ Build Tools。
- 前端使用组件挂载测试、业务逻辑单元测试、静态架构与协议断言。文件范围包含 `apps/desktop/src`、`packages/app-tests` 及 `docs/lib`。
- 原生验收使用 `.cache/remote-upgrade-data` 隔离配置、回环 SSH / SFTP 服务及本地模型响应服务，没有使用用户生产连接凭据。
- 真实终端执行采用可识别的输出标记，区分命令回显与命令实际输出；只确认输入和观察结果，不从终端快照推断可靠退出码。
- 首轮大规模并发产生部分超时；受影响文件随后以受控并发独立或集中复测。超时、断言错误与环境模拟不兼容分别记录，没有通过跳过失败用例获得通过结果。

最终原生程序使用开发配置构建，日志显示 `unoptimized + debuginfo`。这不等于 release 优化、代码签名或安装 / 卸载验证已经完成。

## 3. 本轮功能覆盖

| 功能 | 已覆盖行为 | 当前验证边界 |
| --- | --- | --- |
| 主机分组 | 创建、重命名、删除、空分组保存、折叠恢复、按主机 / 分组搜索、表单内选择和新建分组 | 分组删除只将主机移入默认分组，不删除已连接会话；最终桌面验收已执行，数据库侧栏隐藏无跳过 |
| 主机档案与迁移 | `milierx.host-workspace.v2` 原子保存、旧 `milierx.host-profiles.v1` 迁移、损坏记录清理、秘密字段剔除 | 密码 / 私钥口令不落档案；AI 上下文不包含密码、口令或私钥路径 |
| 终端生命周期 | 本地 / SSH 标签、结束后重连、关闭与取消竞态、监听资源回收、切换工作台继续输入输出 | CMD / WSL 入口存在不代表所有系统、发行版和全屏程序均已验收 |
| 共享工具栏 | 主机页面新建主机 / 终端、AI、历史、SQL 库、设置、驱动和插件中心的路由 | 数据库侧栏、左右文件面板隐藏 / 恢复，MCP 与 AI / 历史 / SQL 库互斥，特殊页面往返后持续输入输出均在最终桌面矩阵通过 |
| 终端 AI Agent | API 模型选择、逐条命令确认、停止、会话绑定、输出分享开关、观察后继续推理、动作过期 / 重复点击保护 | 单次请求最多 8 轮，观察最多 12,000 字符；真实外部模型服务尚未验收 |
| AI 流取消 | 等待监听建立前取消、监听建立期间取消、调用后取消、忽略迟到数据、释放监听；HTTP 显式取消请求 | 传输层回归通过，外部模型的服务端行为仍依赖其实现 |
| 终端 MCP | 会话默认隐藏、显式授权 / 撤销、授权后输出游标、每次命令单独确认、不记住同意、白名单、全局访问级别 | 桌面内置 HTTP 服务已在最终程序与回环客户端验收；不包含任意创建 SSH 主机或静默执行 |
| SFTP | 真实回环目录浏览、文件传输、SHA-256、取消清理、覆盖保护、重命名与删除；MCP 目录浏览 | 本轮新增 MCP 仅提供目录读取，不宣称通用文件写入工具或断点续传 |
| 数据库驱动准备 | 已安装复用、准备等待、失败阻止连接、取消、驱动映射、Java / JDBC 下载来源透传 | 下载 / 安装成功与目标数据库认证、查询成功分别验收；自定义 JAR 与专有驱动仍由用户提供 |
| 产品身份 | MilierX 名称 / 图标、私有仓库与 Releases 导航、历史上游应用更新 URL 映射、独立数据路径 | 上游驱动 / 插件协议及真实来源链接保留兼容，不混作 MilierX 应用发布 |

## 4. 全前端发现的问题与处理

### 4.1 已修复的产品缺陷

1. **主机工作台与右侧功能路由脱节。** 将共享侧栏放在数据库专属可见容器之外，主机工作台新建操作、快捷键及设置页入口按当前工作台路由。数据库侧栏 / 文件面板增加工作台可见条件；MCP 与 AI、历史、SQL 库面板统一关闭逻辑，避免挤占终端或操作打开后不可见。
2. **新增终端组件直接使用 `crypto.randomUUID()`。** 3 个组件共 7 处调用改用共享 `uuid()`，避免普通 HTTP 预览缺少安全上下文时直接报错。原有调用点审计断言保持不变，主机与 AI 组件回归 27 项通过。
3. **新增 MCP 文案缺少翻译。** 为 12 种语言补齐主机终端和 SFTP 工具集标题 / 说明，原有“必须有本地翻译”和插值参数断言保持不变。
4. **Java / JDBC 运行环境准备遗漏下载源。** 后端边界按当前设置传递官方 / 镜像来源，并保留运行时与操作 ID；相关启动边界及驱动准备测试复测通过。
5. **MCP 配置和授权存在陈旧状态风险。** 刷新服务状态失败后清空旧 token / 运行状态；切换会话使旧的待授权操作失效，避免错误会话继承结果。终端命令确认不使用历史记忆授权。
6. **MCP 工具输入 schema 回归。** 工具无字段请求仍需公布对象 `properties`；修正后最新 MCP Rust 全套 297 项通过。

### 4.2 测试环境与旧断言兼容问题

| 问题类型 | 修复与验证原则 |
| --- | --- |
| 旧 DBX 品牌、仓库和数据目录断言 | 对齐 MilierX 文案、项目 Releases 和 `.milierx` 路径；上游文档元数据测试改读保留的上游 README，不把根项目说明改回上游品牌 |
| 驱动准备增加异步链后，表单保存断言过早执行 | 补齐安装 / Java / JDBC / 本地缓存接口模拟，等待完整异步链；保留密码空格、SQL Server 认证、SSH 本地端口、深链和 TDengine 端口原断言 |
| 代码抽取式测试缺少新侧栏依赖 | 为测试执行上下文补充主机 MCP 等状态，使抽取逻辑与实际应用依赖一致；保留导航目标断言 |
| Windows 执行 POSIX / macOS 工作流夹具失败 | 仅测试夹具使用明确的 Node、Python、Git Bash 与原生工具路径，兼容路径分隔符和字节传输；保留签名前后文件、签名参数、失败传播及校验和断言。通过不代表在真实 macOS 完成签名 |
| Git 仓库跨用户所有权检查 | i18n 解析器测试仅为子进程指定当前精确 checkout 的 `safe.directory`，不修改用户全局 Git 配置 |
| 大型组件初次加载超时 | 保留功能断言，待资源恢复后复跑。调试恢复、虚拟列表和插件等相关文件随后通过；这说明复测结果，不能反推首轮没有失败 |

首轮还记录 `useAppUpdater.spec.ts` 的 `unsaved grid` 未捕获拒绝。该文件已纳入后续失败文件复测，最终集中复测未报告未捕获错误；首轮异常仍保留在历史记录中。

### 4.3 首轮失败文件复测范围

首轮 34 个失败文件覆盖以下组别。修复后的最终集中轮已完成：34 文件、1,017 项全部通过；此前 33 文件通过及单文件 7 项通过属于中间记录。

| 组别 | 首轮失败文件 |
| --- | --- |
| 品牌、配置、文档与基础边界 | `docs/lib/metadata.test.ts`；`packages/app-tests/appUpdater.test.ts`、`i18nAutofillParser.test.ts`、`uiTuningPermissions.test.ts`；`windowsInstallerTemplate.spec.ts`；`updatePreparation.spec.ts`；`apiStartupBoundary.spec.ts`；`uuidCallSites.spec.ts` |
| 更新与发布流程 | `packages/app-tests/mcpReleaseSigning.test.ts`；`UpdateDialog.spec.ts`；`useAppUpdater.spec.ts`；`App.settingsManualUpdateCheck.spec.ts` |
| 连接与驱动 | `connectionStore.metadataLoading.spec.ts`、`connectionStore.savePassword.spec.ts`；`AgentOfflineExportDialog.spec.ts`；`ConnectionDialog.deepLinkEdit.spec.ts`、`ConnectionDialog.editFields.spec.ts`、`ConnectionDialog.savePassword.spec.ts`、`ConnectionDialog.sqlServerAuthentication.spec.ts`、`ConnectionDialog.sshLocalPort.spec.ts`；`automaticDriverInstall.spec.ts` |
| 编辑器、调试与侧栏 | `TableStructureEditor.primaryKey.spec.ts`；`PlDebugRecoveryDialog.public.spec.ts`；`EditorSettingsDialog.searchNavigation.integration.spec.ts`；`QueryHistory.mcpNavigation.spec.ts`；`DataGridBatchPasteFromCell.spec.ts`；`DetachedEditorAi.spec.ts`；`EditorToolbar.mount.spec.ts`；`OracleInvalidObjectsDialog.spec.ts`；`SidebarTreeRuntimeHost.connectionCopyMenu.spec.ts`；`plDebugStepShortcut.spec.ts` |
| 插件、Redis 与 MCP 文案 | `PluginContributionsPanelBatch.spec.ts`；`redisDeleteGroupExecution.spec.ts`；`mcpPermissionLocales.spec.ts` |

完整绝对路径、每项用例与失败信息以首轮 JSON 和复测 JSON 为准。上述文件名简写不改变实际测试覆盖。

## 5. 最终原生验收证据

以下五份报告已在最终构建的隔离桌面程序中顺序执行完成。时间使用 Asia/Shanghai；对应 JSON 内保存 UTC 时间。

| 最终验收记录 | 已验证内容 | 时间与局限 |
| --- | --- | --- |
| `.cache/remote-ai-native-verification.json` | 真实 WebView2、HTTP SSE、确认前不写终端、确认后真实 PowerShell 输出、第二轮模型观察；分享文本无终端控制序列 | 11:39:26 通过。使用本地确定性响应服务，`externalAiContacted: false`；不代表真实云模型认证 / 兼容性通过，也没有命令退出码证明 |
| `.cache/remote-groups-native-verification.json` | 空分组、主机分组选择、重命名、搜索 / 折叠、重载持久化、删除移回默认；顶部主机 / 终端、历史 / 设置路由；页面切换后真实 PowerShell 输入输出 | 11:41:45 通过。`databaseSidebarHiddenInRemote: true`，本次没有跳过侧栏断言；未连接测试主机 |
| `.cache/remote-toolbar-native-verification.json` | 右上角与工作区入口、MCP / AI / 历史 / SQL 库互斥；设置 / 驱动 / 插件 / MCP 设置路由；左右数据库文件面板只在数据库工作台显示；矩阵后真实 PowerShell 输入输出 | 11:43:35 通过。关键截图已核对；未提交模型请求、安装驱动或打开数据库连接，相关服务行为由其他报告验证 |
| `.cache/remote-mcp-native-verification.json` | 真实 HTTP initialize / tools/list、未授权隐藏 / 拒读、授权前输出隔离、游标、拒绝不发送、同意后真实 PTY、撤销待批准命令、不记住同意、SSH SFTP 目录、只读与工具白名单 | 11:46:01 通过。测试客户端、终端和 SSH 服务均为本机回环夹具；不等于所有外部 MCP 客户端或生产 SSH 服务验收 |
| `.cache/remote-upgrade-core-verification.json` | PowerShell、SSH 密码 / 私钥、错误密码与主机密钥变化拒绝、SFTP SHA-256 / 取消清理 / 不覆盖 / 重命名 / 删除、真实 SQLite 增删改查、事务提交与错误后回滚、终端 / SFTP 界面与主机档案秘密隔离 | 11:46:29 通过。SQLite 成功不扩展为 Oracle、MySQL、PostgreSQL 等真实数据库成功 |

五份报告均为通过，分组侧栏断言没有跳过。首轮旧程序曾跳过该条，此次最终复验已覆盖；首轮结果不再用作最终侧栏验收依据。工具栏截图见 `.cache/milierx-remote-toolbar-mcp.png`、`.cache/milierx-remote-toolbar-result.png`，可以核对终端主体、MCP 面板和独立命令输出。

## 6. 尚未验证与明确限制

- **Oracle 连接问题未解决。** `ORA-12514` 与备用描述符 `ORA-12505` 需要目标监听实际服务名 / SID 及对应配置验证；本报告不声称已修复。
- 本轮不包含独立生产 MySQL、PostgreSQL、Redis、CnosDB 等服务的完整认证、查询、事务和兼容性验收。驱动准备、模拟用例或 UI 入口都不能替代真实连接结果。
- AI 原生验收使用本地响应服务，真实外部 API 模型、CLI Agent 和不同第三方 MCP 客户端仍需按其环境验证。终端 AI 面板直接使用 API 提供商，CLI Agent 通过 MCP 接入。
- SSH Agent、MFA、不同 SSH 服务端、跨公网连接、WSL 发行版、全屏终端程序及长时间稳定性不在已完成证据范围内。
- RDP / VNC、高级跳板、XTerminal 配置迁移、断点续传仍未实现；本轮 MCP 不提供任意主机创建或通用 SFTP 文件修改。
- 52 条静态检查警告和前端分包警告仍存在，不以退出码成功声称零告警。未开展与本轮无关的大范围告警清扫。
- 未对用户现有安装执行覆盖安装或卸载。安装包使用生产前端与 Rust 调试构建，未签名；独立签名自动更新服务未建立，上游自动更新保持关闭。便携数据路径已用独立副本实测。

## 7. 交付记录

| 项目 | 当前状态 | 完成标准 |
| --- | --- | --- |
| 最终 34 失败文件集中复测 | **已完成** | 34 文件、1,017 项通过，未报告未捕获错误；保留原首轮跳过记录 |
| 最终原生构建 | **已完成** | 构建 6 分 17 秒，日志 `.cache/remote-upgrade-native-build.log` |
| 最终桌面交互 | **已完成** | 工具栏、MCP / AI / 历史 / SQL 库互斥、设置 / 驱动 / 插件导航、数据库侧栏隐藏与会话持续输入输出通过 |
| 最终 AI / MCP / 核心会话复验 | **已完成** | 五份通过报告对应最终程序；本地夹具与外部服务限制见第 5、6 节 |
| 安装包与便携包 | **已生成并校验** | NSIS 完成；安装器及主程序 MilierX 名称、0.1.1 版本资源和图标已核对；ZIP CRC、包内程序一致性和无运行数据打包通过 |
| 便携启动 | **已通过** | 独立副本不设置数据目录环境变量，实测 `portable.milierx` 将数据写入副本旁 `data`；验收副本与最终程序 SHA-256 一致 |
| 发布目标 | 私有仓库版本 `v0.1.1-dev.20261211` | [MilierX 0.1.1](https://github.com/hw10181913/MilierX/releases/tag/v0.1.1-dev.20261211)；发布流程核对远端源码提交和附件字节数、SHA-256 后公开该私有仓库内的预发布版本 |

交付文件为 `MilierX_0.1.1_x64-setup.exe`、`MilierX_0.1.1_dev_x64-portable.zip`、`MilierX_0.1.1_SHA256SUMS.txt`、`MilierX_0.1.1_安装包构建.log` 和本测试报告。校验和单独提供，避免将压缩包的自身哈希嵌入其内部说明。0.1.0 历史版本与附件保持原样。

安装器首次检查时仍显示 NSIS 默认图标，已在 `tauri.conf.json` 显式配置安装器和卸载器图标为 `icons/icon.ico`，重新打包后提取最终安装器图标并核对为 MilierDesk 品牌。便携启动检查也修正了 WebView 页面创建前立即断言的验证脚本时序，复测通过；这项修正未涉及产品代码。

完整原生测试程序首次启动返回 `STATUS_ENTRYPOINT_NOT_FOUND`（0xc0000139），未执行任何用例。检查确认该测试 EXE 没有资源清单，而导入的 `TaskDialogIndirect` 需要 Common-Controls v6；正式 MilierX 程序已包含相应清单。只在 `.cache` 独立测试副本嵌入正式清单后，`remote_` 过滤的 20 项测试实际运行并全部通过，另 580 项未匹配该过滤器；不宣称执行全部原生应用单元测试。

本报告以日志和执行记录为依据，不覆盖首轮失败事实，也不把复测拼接结果写成一次新的全量通过。
