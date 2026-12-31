# MilierX 个人空间身份服务

如果组织已有实现下方登录和资料接口的 MilierX 身份服务，直接在「AI 工作台」填写该服务的 HTTPS 根地址。仅需个人同步时，也可以选择直接登录 Nextcloud。

此目录提供一个可选的身份适配器。管理员用 Nextcloud 用户 ID 建立授权清单，用户在 MilierX 登录时填写自己的 Nextcloud 用户 ID 和专用应用密码。适配器调用 Nextcloud OCS 验证该身份，向桌面客户端提供个人空间与服务清单。桌面端独立检查 WebDAV 权限，直接与 Nextcloud 同步。身份适配器不接收会话和文件。

## 部署

1. 使用 Node.js 24.2 或更新版本，无需安装额外依赖。在项目根目录运行 `node --test deploy/milierx-identity/server.test.mjs`，测试只访问临时回环服务。
2. 把 [示例](config.example.json) 复制到仓库外仅服务账号可读的目录。替换 `nextcloud` 和 `users`，保留 Nextcloud 的部署子目录，省略 `remote.php` 等后缀。仅清单内的真实用户 ID 可以登录，邮箱别名和显示名可能与用户 ID 不同。
3. 每个用户单独配置 `models` 和 `mcp`，可留空数组。模型和 MCP 服务地址使用 HTTPS，回环地址可用 HTTP。地址不得内嵌凭据或查询参数。`settings` 仅放可公开给本人的偏好，不保存密钥。更新清单后重启适配器，用户需要重新登录。
4. 通过服务管理器为各用户注入 `apiKeyEnv` 与 `tokenEnv` 所指定的环境变量，变量名必须以 `MILIERX_GRANT_` 开头。无需认证时省略对应字段。**授权密钥会下发到该用户的桌面设备**，只使用可向其分发的最小权限个人凭据。组织级共享密钥应留在组织的模型网关中。
5. 设置 `MILIERX_IDENTITY_CONFIG` 为配置文件路径，可选 `MILIERX_IDENTITY_PORT`，默认 8765。使用项目根目录执行下列命令。

```powershell
$env:MILIERX_IDENTITY_CONFIG = 'C:\ProgramData\MilierX\identity.json'
node deploy/milierx-identity/server.mjs
```

服务只监听 `127.0.0.1`。同机客户端可填 `http://127.0.0.1:8765`。多机使用时，由组织的 HTTPS 反向代理将 `/api/v1/ai/` 请求转发到同机回环端口，保留请求方法、路径、授权头以及 JSON 正文。仅允许可信客户端访问，限制请求速率，禁用代理缓存、请求体及认证头日志。建议对该路径关闭跨域浏览器访问。客户端应使用系统信任的证书。

用户应在 Nextcloud 的个人安全设置中单独生成应用密码。OCS 验证成功只能说明 Nextcloud 接受该凭据，无法确认其类型，请勿填写主密码。适配器会在每次登录和获取资料时读取 `/ocs/v2.php/cloud/user?format=json`，拒绝跟随重定向。模型和工具地址由桌面端访问，回环模型指向**用户设备**。

## 会话与权限

- 单实例运行。登录票据和本次应用密码仅存放在服务进程内存中。固定有效期由 `ttlMinutes` 设置，可选 1 到 1440 分钟，默认 480 分钟。到期或进程重启后需重新登录。每个用户每分钟最多尝试登录 10 次。
- 退出时可撤销票据。若设备离线，服务端保留票据直到到期或凭据验证失败。紧急撤权时，请在 Nextcloud 撤销应用密码，并在相关服务撤销该用户的模型密钥与 MCP 令牌。仅使登录票据过期不会自动撤销已发放的第三方凭据。
- 网络或 OCS 异常返回 502，保留未到期的票据供重试。凭据失效、身份不一致或账号停用时返回 401，撤销对应票据。客户端应保留本地变更，重新认证后再同步。

## 兼容接口

| 请求 | 请求内容 | 成功响应 |
| --- | --- | --- |
| `POST /api/v1/ai/login` | JSON `{ "username": "...", "password": "..." }` | 200，响应包含用户资料、登录票据和 Nextcloud 应用密码 |
| `GET /api/v1/ai/profile` | Bearer 登录票据 | 200，同一用户资料，省略登录票据和 Nextcloud 应用密码 |
| `POST /api/v1/ai/logout` | Bearer 登录票据 | 204，撤销本次会话 |

登录响应示例如下。真实服务用用户授权值替换示例占位符。模型及 MCP 项的字段沿用 [配置示例](config.example.json)，将 `apiKeyEnv` 和 `tokenEnv` 分别替换为 `apiKey` 和 `token`。每次获取资料时都应下发完整授权清单和仍有效的模型及工具凭据，省略会撤销相应的本机授权。可在 `settings.defaultModelId` 填写当前用户授权列表中的模型 ID。接口不得返回调试日志或其他用户资料。

```json
{
  "userId": "example-user",
  "displayName": "示例用户",
  "token": "<登录票据>",
  "nextcloud": {
    "serverUrl": "https://cloud.example.org/office",
    "username": "example-user",
    "appPassword": "<应用密码>"
  },
  "models": [],
  "mcp": [],
  "settings": {}
}
```

登录模式、身份服务根地址、用户 ID、Nextcloud 地址和存储用户名共同决定个人空间。调整绑定前请确认旧设备上的待同步数据已处理完毕，切换接入方式后使用不同的空间。
