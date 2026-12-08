# t3-quota-bridge

为 **T3 Code** 返回可直接显示的 **Codex 配额数字**：5 小时、周额度、代码审查额度和重置时间。零 npm 依赖，需要 Node.js 18+。

**AGY / Antigravity 额度获取已移除**，请使用 T3 官方原生功能。本服务不再读取 Google 凭据、不启动 `agy`，也不请求其配额接口。

## 安装与升级

Windows PowerShell：

```powershell
irm https://raw.githubusercontent.com/Grails125/t3-quota-bridge/main/install-windows.ps1 | iex
```

如果覆盖已有计划任务时提示 Access denied，请在管理员 PowerShell 中运行同一命令。

macOS / Linux：

```bash
curl -fsSL https://raw.githubusercontent.com/Grails125/t3-quota-bridge/main/install-unix.sh | bash
```

安装器将两个 JS 模块放到 `~/.t3/quota-bridge/`，设置后台自启，备份 T3 设置并注册 **Codex quota** HTTP 来源。原默认地址上的 `local-antigravity-codex` 来源会迁移为 `local-codex`，保留 AGY 实例及其他设置。旧的 `agy-home` 不会被删除，但服务不再使用它。

Windows 启动器支持空格、中文路径，并将 Node 退出码传回计划任务。安装验证失败会明确报错。

## 配额与账号

此服务显示 **Codex 配额**，不是 ChatGPT 共享订阅总额度。

- 使用本机 Codex CLI `auth.json` 中的访问令牌查询真实配额。
- T3 ChatGPT token-sharing 凭据无法访问此配额接口；不会将其发送到 `wham/usage`。
- 自动读取 T3 Codex 实例列表，并在可用时只读核对当前登录邮箱，使用匹配账号的 CLI 凭据，不把 PRO1 的数字复制给 PRO2。
- 凭据缺失、身份不符或接口没有返回数值时，不伪造 0%，具体原因见 `/health`。
- 登录文件只读使用，不独立轮换或覆盖 refresh token。遇到 401/403，请打开对应 Codex 客户端或重新运行该账号的 `codex login`，然后刷新。

默认候选文件：`CODEX_AUTH_FILE`、`$CODEX_HOME/auth.json`、`~/.codex/auth.json`，以及 T3 实例配置中的 Codex home。T3 托管身份存储格式如有变化，无法确认身份时会停止显示该实例数据。

### 多账号配置

每个账号使用独立的 Codex CLI 登录目录。第二个账号可以在另一个终端登录，不改变现有 T3 登录：

```powershell
$env:CODEX_HOME = "$env:USERPROFILE\.codex-pro2"
codex login
```

macOS / Linux：

```bash
CODEX_HOME="$HOME/.codex-pro2" codex login
```

将仓库中的 `codex-accounts.example.json` 复制到安装目录 `~/.t3/quota-bridge/codex-accounts.json`，填写实际实例 ID 和各自的登录文件：

```json
{
  "accounts": [
    { "providerInstanceId": "codex", "label": "PRO1", "authFile": "~/.codex/auth.json" },
    { "providerInstanceId": "codex_pro2", "label": "PRO2", "authFile": "~/.codex-pro2/auth.json" }
  ]
}
```

实例 ID 来自 `~/.t3/userdata/settings.json` 的 `providerInstances` 键，不能用显示名称代替；示例的 `codex_pro2` 需要替换为本机实际 ID。配置每次刷新重新读取，无需重启。若 T3 存有当前账号身份，显式配置也必须与其匹配。未托管的实例可设置 `expectedEmail` 进行校验。不要提交真实登录文件或令牌。

## 接口

- `GET http://127.0.0.1:18379/quota`：T3 `HttpQuotaResponse v1`，只有 Codex 账号；`?refresh=1` 强制刷新。
- `GET http://127.0.0.1:18379/health`：各实例是否可用、缓存是否陈旧、更新时间和失败原因。服务 `ok: true` 表示监听正常，账号状态单独报告。

返回格式示例：

```json
{
  "version": 1,
  "accounts": [{
    "id": "codex:codex",
    "label": "PRO1 · Codex",
    "providerInstanceId": "codex",
    "windows": [{
      "id": "codex_primary",
      "kind": "session",
      "label": "5h",
      "usedPercent": 37.5,
      "windowDurationMins": 300,
      "resetsAt": "2027-01-15T08:00:00.000Z"
    }]
  }]
}
```

`usedPercent: 37.5` 表示已用 37.5%、剩余 62.5%。每个账号单独缓存；临时失败最多保留 30 分钟的上一份成功结果，`/health` 标记 `stale`。换账号时立即丢弃旧数据。

## 环境变量

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `QUOTA_BRIDGE_HOST` | `127.0.0.1` | 监听地址，对其他设备开放时应配合令牌 |
| `QUOTA_BRIDGE_PORT` | `18379` | 监听端口 |
| `QUOTA_BRIDGE_TOKEN` | 空 | HTTP Bearer 令牌 |
| `QUOTA_BRIDGE_PROXY` | 自动探测 | 上游 HTTP CONNECT 代理，也读取 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` |
| `CODEX_AUTH_FILE` | 自动发现 | Codex CLI 登录文件候选 |
| `CODEX_HOME` | `~/.codex` | Codex CLI 目录候选 |
| `CODEX_INSTANCE_ID` | `codex` | 没有 T3 Codex 实例配置时使用的 ID |
| `CODEX_ACCOUNTS_FILE` | 安装目录的 `codex-accounts.json` | 多账号配置 |
| `T3_SETTINGS_FILE` | `~/.t3/userdata/settings.json` | T3 实例与身份元数据的位置 |
| `QUOTA_CACHE_TTL_MS` | `60000` | 缓存刷新间隔 |
| `QUOTA_BG_REFRESH_MS` | `120000` | 后台刷新间隔 |

自定义环境变量需设置在后台任务环境中；安装器会保存端口，账号路径推荐使用配置文件。日志不输出令牌或邮箱。

## 开发验证

```bash
node --test server.test.js
node --check server.js
node --check codex-quota.js
```

Windows 安装器测试：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File ./test-windows-installer.ps1
```

## License

MIT
