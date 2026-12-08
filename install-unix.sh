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

# 2. Install the Codex bridge modules
mkdir -p "$INSTALL_DIR"
for FILE in codex-quota.js server.js; do
  if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/$FILE" ]; then
    if [ "$SCRIPT_DIR/$FILE" != "$INSTALL_DIR/$FILE" ]; then
      cp "$SCRIPT_DIR/$FILE" "$INSTALL_DIR/$FILE"
    fi
  else
    echo "Downloading $FILE from $REPO_RAW_BASE/$FILE ..."
    curl -fsSL "$REPO_RAW_BASE/$FILE" -o "$INSTALL_DIR/$FILE"
  fi
  "$NODE_BIN" --check "$INSTALL_DIR/$FILE"
done
echo "[2/5] Installed Codex bridge to $INSTALL_DIR"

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
Description=Local Codex quota bridge for T3 Code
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
  systemctl --user enable t3-quota-bridge.service
  systemctl --user restart t3-quota-bridge.service
  echo "[3/5] Installed and started systemd user service: t3-quota-bridge.service"
else
  pkill -f "$INSTALL_DIR/server.js" 2>/dev/null || true
  QUOTA_BRIDGE_PORT="$PORT" nohup "$NODE_BIN" "$INSTALL_DIR/server.js" >/dev/null 2>&1 &
  echo "[3/5] Started in background with nohup (no systemd user session detected)"
fi

# 4. Patch T3 Code settings.json safely (with backup)
if [ -f "$SETTINGS_PATH" ]; then
  BACKUP_PATH="${SETTINGS_PATH}.bak-quota-$(date +%Y%m%d-%H%M%S)"
  cp "$SETTINGS_PATH" "$BACKUP_PATH"
  "$NODE_BIN" "$INSTALL_DIR/server.js" --install-settings "$SETTINGS_PATH" "$PORT"
  echo "[4/5] Updated T3 Code settings (backup: $BACKUP_PATH)"
else
  echo "[4/5] Warning: $SETTINGS_PATH not found. Add HTTP quota source manually in T3 Code: http://127.0.0.1:$PORT/quota"
fi

# 5. Verify startup separately from account credential availability
echo "[5/5] Waiting for Codex quota bridge startup..."
READY=0
for ATTEMPT in $(seq 1 20); do
  if curl -fsS --max-time 2 --noproxy "*" "http://127.0.0.1:$PORT/health" > /dev/null; then
    READY=1
    break
  fi
  sleep 1
done
if [ "$READY" != 1 ]; then
  echo "Error: quota bridge did not start. Check $INSTALL_DIR/bridge.log" >&2
  exit 1
fi
curl -fsS --max-time 90 --noproxy "*" "http://127.0.0.1:$PORT/quota"
echo ""
curl -fsS --max-time 5 --noproxy "*" "http://127.0.0.1:$PORT/health"
echo ""
