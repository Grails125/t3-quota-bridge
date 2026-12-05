$ErrorActionPreference = "Stop"

$repoRawBase = if ($env:T3_QUOTA_BRIDGE_RAW_BASE) {
  $env:T3_QUOTA_BRIDGE_RAW_BASE.TrimEnd("/")
} else {
  "https://raw.githubusercontent.com/Grails125/t3-quota-bridge/main"
}

$scriptPath = $MyInvocation.MyCommand.Path
$scriptDir = if ($scriptPath) { Split-Path -Parent $scriptPath } else { "" }
$installDir = Join-Path $env:USERPROFILE ".t3\quota-bridge"
$settingsPath = Join-Path $env:USERPROFILE ".t3\userdata\settings.json"
$port = if ($env:QUOTA_BRIDGE_PORT) { [int]$env:QUOTA_BRIDGE_PORT } else { 18379 }

# 1. Locate Node.js
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Error "Node.js (v18+) not found in PATH. Please install Node.js first."
  exit 1
}
$nodeExe = $nodeCmd.Source
Write-Host "[1/5] Node.js: $nodeExe"

# 2. Install server.js into ~/.t3/quota-bridge (local copy or download from GitHub)
New-Item -ItemType Directory -Force -Path $installDir | Out-Null
$dstServer = Join-Path $installDir "server.js"
$localServer = if ($scriptDir) { Join-Path $scriptDir "server.js" } else { "" }

if ($localServer -and (Test-Path $localServer)) {
  if ($localServer -ne $dstServer) {
    Copy-Item $localServer $dstServer -Force
  }
} else {
  Write-Host "Downloading server.js from $repoRawBase/server.js ..."
  Invoke-WebRequest -Uri "$repoRawBase/server.js" -OutFile $dstServer -UseBasicParsing
}

# Generate silent VBS launcher with this machine's node.exe path
$vbsPath = Join-Path $installDir "start-hidden.vbs"
$vbsContent = "Set shell = CreateObject(""WScript.Shell"")`r`nshell.Run """"" + $nodeExe + """"" """"" + $dstServer + """"", 0, False`r`n"
Set-Content -Path $vbsPath -Value $vbsContent -Encoding ASCII
Write-Host "[2/5] Installed files to $installDir"

# 3. Stop any existing listener on $port and register Scheduled Task for auto-start
$existing = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if ($existing) {
  $existing | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 600
}

$action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$vbsPath`"" -WorkingDirectory $installDir
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$taskSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName "T3QuotaBridge" -Action $action -Trigger $trigger -Settings $taskSettings -Description "Local HTTP quota bridge for Antigravity and Codex in T3 Code" -Force | Out-Null
Start-ScheduledTask -TaskName "T3QuotaBridge"
Write-Host "[3/5] Registered and started Scheduled Task: T3QuotaBridge"

# 4. Patch T3 Code settings.json safely (with backup)
if (Test-Path $settingsPath) {
  $backupPath = "$settingsPath.bak-quota-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
  Copy-Item $settingsPath $backupPath -Force
  $nodePatch = @"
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
"@
  & $nodeExe -e $nodePatch $settingsPath $port
  Write-Host "[4/5] Updated T3 Code settings (backup: $backupPath)"
} else {
  Write-Warning "[4/5] T3 Code settings.json not found at $settingsPath. Add HTTP quota source manually in T3 Code: http://127.0.0.1:$port/quota"
}

# 5. Verify live endpoint
Write-Host "[5/5] Waiting for initial quota fetch..."
Start-Sleep -Seconds 3
try {
  $quota = curl.exe -sS --max-time 30 --noproxy "*" "http://127.0.0.1:$port/quota"
  Write-Host "Quota response:"
  Write-Host $quota
  $health = curl.exe -sS --max-time 5 --noproxy "*" "http://127.0.0.1:$port/health"
  Write-Host "Health:"
  Write-Host $health
} catch {
  Write-Warning "Could not query http://127.0.0.1:$port/quota yet. Check $installDir\bridge.log"
}
