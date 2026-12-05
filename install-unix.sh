#!/usr/bin/env bash
set -euo pipefail

REPO_RAW_BASE="${T3_QUOTA_BRIDGE_RAW_BASE:-https://raw.githubusercontent.com/Grails125/t3-quota-bridge/main}"
INSTALL_DIR="$HOME/.t3/quota-bridge"
SETTINGS_PATH="$HOME/.t3/userdata/settings.json"
PORT="${QUOTA_BRIDGE_PORT:-18379}"

SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

# 1. Locate Node.js
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "Error: Node.js (v18+) not found in PATH. Please install Node.js first." >&2
  exit 1
fi
echo "[1/5] Node.js: $NODE_BIN"

# 2. Install server.js into ~/.t3/quota-bridge (local copy or download from GitHub)
mkdir -p "$INSTALL_DIR"
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/server.js" ]; then
  if [ "$SCRIPT_DIR/server.js" != "$INSTALL_DIR/server.js" ]; then
    cp "$SCRIPT_DIR/server.js" "$INSTALL_DIR/server.js"
  fi
else
  echo "Downloading server.js from $REPO_RAW_BASE/server.js ..."
  curl -fsSL "$REPO_RAW_BASE/server.js" -o "$INSTALL_DIR/server.js"
fi
echo "[2/5] Installed server.js to $INSTALL_DIR"

# 3. Configure background auto-start (macOS launchd or Linux systemd --user)
OS_NAME="$(uname -s)"
if [ "$OS_NAME" = "Darwin" ]; then
  PLIST="$HOME/Library/LaunchAgents/com.t3.quota-bridge.plist"
  mkdir -p "$HOME/Library/LaunchAgents"
  launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.t3.quota-bridge</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$INSTALL_DIR/server.js</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$INSTALL_DIR</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$(dirname "$NODE_BIN"):/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string>
    <key>QUOTA_BRIDGE_PORT</key>
    <string>$PORT</string>
  </dict>
</dict>
</plist>
EOF
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
  echo "[3/5] Installed and started macOS LaunchAgent: com.t3.quota-bridge"
elif command -v systemctl >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1; then
  UNIT_DIR="$HOME/.config/systemd/user"
  UNIT_FILE="$UNIT_DIR/t3-quota-bridge.service"
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT_FILE" <<EOF
[Unit]
Description=Local HTTP quota bridge for Antigravity and Codex in T3 Code
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$INSTALL_DIR
ExecStart=$NODE_BIN $INSTALL_DIR/server.js
Restart=on-failure
RestartSec=5
Environment=QUOTA_BRIDGE_PORT=$PORT

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now t3-quota-bridge.service
  echo "[3/5] Installed and started systemd user service: t3-quota-bridge.service"
else
  pkill -f "$INSTALL_DIR/server.js" 2>/dev/null || true
  nohup "$NODE_BIN" "$INSTALL_DIR/server.js" >/dev/null 2>&1 &
  echo "[3/5] Started in background with nohup (no systemd user session detected)"
fi

# 4. Patch T3 Code settings.json safely (with backup)
if [ -f "$SETTINGS_PATH" ]; then
  BACKUP_PATH="${SETTINGS_PATH}.bak-quota-$(date +%Y%m%d-%H%M%S)"
  cp "$SETTINGS_PATH" "$BACKUP_PATH"
  "$NODE_BIN" -e "
const fs = require('fs');
const p = process.argv[1];
const port = process.argv[2];
const data = JSON.parse(fs.readFileSync(p, 'utf8'));
data.usageLimitSources = data.usageLimitSources || {};
data.usageLimitSources['local-antigravity-codex'] = {
  kind: 'http',
  label: 'Antigravity & Codex',
  url: 'http://127.0.0.1:' + port + '/quota',
  managementKey: '',
  enabled: true
};
fs.writeFileSync(p, JSON.stringify(data, null, 2) + '\n', 'utf8');
" "$SETTINGS_PATH" "$PORT"
  echo "[4/5] Updated T3 Code settings (backup: $BACKUP_PATH)"
else
  echo "[4/5] Warning: $SETTINGS_PATH not found. Add HTTP quota source manually in T3 Code: http://127.0.0.1:$PORT/quota"
fi

# 5. Verify live endpoint
echo "[5/5] Waiting for initial quota fetch..."
sleep 3
curl -sS --max-time 30 --noproxy "*" "http://127.0.0.1:$PORT/quota" || true
echo ""
curl -sS --max-time 5 --noproxy "*" "http://127.0.0.1:$PORT/health" || true
echo ""
