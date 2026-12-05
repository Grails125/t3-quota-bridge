# t3-quota-bridge

Local zero-dependency HTTP quota bridge for **T3 Code** (`usageLimitSources`, `kind: "http"`), exposing live remaining quotas and reset timers for:

- **Antigravity**: all official model groups (e.g. `Gemini`, `Claude / GPT`) with both **5h** and **Weekly** windows (via `agy usage --json`, with Cloud Code API fallback).
- **Codex**: **5h** and **Weekly** windows (via ChatGPT `wham/usage`, with automatic OAuth `refresh_token` renewal).

Pure Node.js (v18+), cross-platform (Windows / macOS / Linux), zero third-party npm packages, and keeps all credentials strictly local to each machine.

---

## 一键安装 / Quick Install

前提：目标电脑已安装 **Node.js 18+** 与 **T3 Code**。

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/Grails125/t3-quota-bridge/main/install-windows.ps1 | iex
```

或克隆后运行：

```powershell
git clone https://github.com/Grails125/t3-quota-bridge.git
cd t3-quota-bridge
powershell -ExecutionPolicy Bypass -File .\install-windows.ps1
```

安装脚本会自动完成：
1. 安装 `server.js` 到 `%USERPROFILE%\.t3\quota-bridge\`
2. 注册 Windows 计划任务 `T3QuotaBridge`（登录静默自启，无控制台窗口）
3. 自动备份并写入 `%USERPROFILE%\.t3\userdata\settings.json` 中的 `usageLimitSources`（T3 Code 自动热加载，无需重启）

### macOS / Linux

```bash
curl -fsSL https://raw.githubusercontent.com/Grails125/t3-quota-bridge/main/install-unix.sh | bash
```

或克隆后运行：

```bash
git clone https://github.com/Grails125/t3-quota-bridge.git
cd t3-quota-bridge
chmod +x ./install-unix.sh && ./install-unix.sh
```

安装脚本会自动完成：
1. 安装 `server.js` 到 `~/.t3/quota-bridge/`
2. 配置开机自启（macOS 使用 `LaunchAgent`，Linux 使用 `systemd --user`）
3. 自动备份并写入 `~/.t3/userdata/settings.json`

---

## 凭证与代理说明 / Credentials & Proxy

- **Antigravity**：自动查找 T3 Code 管理的 `agy` 可执行文件及 OAuth 凭证（`~/.t3/userdata/providers/antigravity/*/antigravity-acp/antigravity-oauth-token` 或 `~/.gemini/antigravity*/antigravity-oauth-token`）。只要该电脑已在 T3 Code 登录过 Antigravity 即可开箱即用。
- **Codex**：按 `CODEX_AUTH_FILE` → `$CODEX_HOME/auth.json` → `~/.codex/auth.json` 查找本地登录凭证，access token 过期自动用 `refresh_token` 续期。若目标电脑尚未在本地登录 Codex CLI，可执行一次 `codex login`；缺少 Codex 凭证时不影响 Antigravity 单独展示。
- **代理**：优先读取 `QUOTA_BRIDGE_PROXY` / `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`；未设置时自动探测常见本机代理端口（`7897`、`7890`、`10809`、`7891`），无代理时自动直连。

## 接口与环境变量 / Endpoints & Env Vars

- `GET http://127.0.0.1:18379/quota` — 返回 T3 Code `HttpQuotaResponse v1` JSON（支持 `?refresh=1` 强制刷新）
- `GET http://127.0.0.1:18379/health` — 查看服务运行状态、代理模式、各供应商最近刷新时间与模型分组详情
- 运行日志：`~/.t3/quota-bridge/bridge.log`

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `QUOTA_BRIDGE_HOST` | `127.0.0.1` | 监听地址（如需局域网访问可设为 `0.0.0.0` 并配合 `QUOTA_BRIDGE_TOKEN`） |
| `QUOTA_BRIDGE_PORT` | `18379` | 监听端口 |
| `QUOTA_BRIDGE_TOKEN` | *(空)* | 可选 Bearer Token 鉴权（对应 T3 Code HTTP Source 的 Token） |
| `QUOTA_BRIDGE_PROXY` | *(自动探测)* | 指定上游代理地址，如 `http://127.0.0.1:7897` |
| `ANTIGRAVITY_INSTANCE_ID` | `antigravity` | 绑定的 T3 Code Antigravity 实例 ID |
| `CODEX_INSTANCE_ID` | `codex` | 绑定的 T3 Code Codex 实例 ID |
| `ANTIGRAVITY_TOKEN_FILE` | *(自动发现)* | 手动指定 Antigravity OAuth 文件路径 |
| `CODEX_AUTH_FILE` | *(自动发现)* | 手动指定 Codex `auth.json` 路径 |
| `AGY_BIN` | *(自动发现)* | 手动指定 `agy` / `agy.exe` 路径 |

## License

MIT
