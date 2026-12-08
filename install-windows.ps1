$ErrorActionPreference = "Stop"

function Write-HiddenLauncher {
  param([string]$NodeExe, [string]$ServerPath, [string]$InstallDir, [string]$LauncherPath, [int]$Port = 18379)
  $nodeVbs = $NodeExe.Replace('"', '""')
  $serverVbs = $ServerPath.Replace('"', '""')
  $dirVbs = $InstallDir.Replace('"', '""')
  $content = @"
Set shell = CreateObject("WScript.Shell")
shell.CurrentDirectory = "$dirVbs"
shell.Environment("Process")("QUOTA_BRIDGE_PORT") = "$Port"
command = Chr(34) & "$nodeVbs" & Chr(34) & " " & Chr(34) & "$serverVbs" & Chr(34)
exitCode = shell.Run(command, 0, True)
WScript.Quit exitCode
"@
  Set-Content -LiteralPath $LauncherPath -Value $content -Encoding Unicode
}

function Get-BridgeJson {
  param([string]$Uri, [int]$TimeoutMs = 5000)
  $request = [System.Net.WebRequest]::Create($Uri)
  $request.Proxy = $null
  $request.Timeout = $TimeoutMs
  $request.ReadWriteTimeout = $TimeoutMs
  $response = $request.GetResponse()
  try {
    $reader = New-Object System.IO.StreamReader($response.GetResponseStream())
    try { $reader.ReadToEnd() | ConvertFrom-Json -ErrorAction Stop } finally { $reader.Dispose() }
  } finally { $response.Dispose() }
}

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

# 2. Install the Codex bridge (local copy or download from GitHub)
New-Item -ItemType Directory -Force -Path $installDir | Out-Null
$dstServer = Join-Path $installDir "server.js"
foreach ($name in @('codex-quota.js', 'server.js')) {
  $destination = Join-Path $installDir $name
  $local = if ($scriptDir) { Join-Path $scriptDir $name } else { "" }
  if ($local -and (Test-Path -LiteralPath $local)) {
    if ($local -ne $destination) { Copy-Item -LiteralPath $local -Destination $destination -Force }
  } else {
    Write-Host "Downloading $name from $repoRawBase/$name ..."
    Invoke-WebRequest -Uri "$repoRawBase/$name" -OutFile $destination -UseBasicParsing
  }
  & $nodeExe --check $destination
  if ($LASTEXITCODE -ne 0) { throw "Invalid JavaScript in $name" }
}

# Generate silent VBS launcher with this machine's node.exe path
$vbsPath = Join-Path $installDir "start-hidden.vbs"
Write-HiddenLauncher -NodeExe $nodeExe -ServerPath $dstServer -InstallDir $installDir -LauncherPath $vbsPath -Port $port
Write-Host "[2/5] Installed files to $installDir"

# 3. Stop any existing listener on $port and register Scheduled Task for auto-start
$existing = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if ($existing) {
  foreach ($listener in $existing) {
    $owner = Get-CimInstance Win32_Process -Filter "ProcessId = $($listener.OwningProcess)"
    if (-not $owner.CommandLine -or $owner.CommandLine -notlike "*$dstServer*") { throw "Port $port belongs to another process; refusing to stop it." }
  }
  $existing | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 600
}

$action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$vbsPath`"" -WorkingDirectory $installDir
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$taskSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName "T3QuotaBridge" -Action $action -Trigger $trigger -Settings $taskSettings -Description "Local Codex quota bridge for T3 Code" -Force | Out-Null
Start-ScheduledTask -TaskName "T3QuotaBridge"
Write-Host "[3/5] Registered and started Scheduled Task: T3QuotaBridge"

# 4. Patch T3 Code settings.json safely (with backup)
if (Test-Path $settingsPath) {
  $backupPath = "$settingsPath.bak-quota-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
  Copy-Item $settingsPath $backupPath -Force
  & $nodeExe $dstServer --install-settings $settingsPath $port
  if ($LASTEXITCODE -ne 0) { throw "Failed to update T3 Code settings (Node exit code $LASTEXITCODE)." }
  Write-Host "[4/5] Updated T3 Code settings (backup: $backupPath)"
} else {
  Write-Warning "[4/5] T3 Code settings.json not found at $settingsPath. Add HTTP quota source manually in T3 Code: http://127.0.0.1:$port/quota"
}

# 5. Verify live endpoint
Write-Host "[5/5] Waiting for quota bridge startup..."
$health = $null
$startupError = $null
$deadline = (Get-Date).AddSeconds(20)
do {
  try {
    $health = Get-BridgeJson -Uri "http://127.0.0.1:$port/health" -TimeoutMs 2000
    if ($health.ok -eq $true) { break }
    throw "Health endpoint did not report ok=true."
  } catch {
    $startupError = $_.Exception.Message
    $health = $null
    Start-Sleep -Milliseconds 500
  }
} while ((Get-Date) -lt $deadline)
if (-not $health) {
  $info = Get-ScheduledTaskInfo -TaskName "T3QuotaBridge"
  throw "Quota bridge did not start. Task result: $($info.LastTaskResult). $startupError Check $installDir\bridge.log"
}
Write-Host "Health:"
Write-Host ($health | ConvertTo-Json -Depth 10)
try {
  $quota = Get-BridgeJson -Uri "http://127.0.0.1:$port/quota" -TimeoutMs 90000
  if ($quota.version -ne 1 -or $null -eq $quota.accounts) { throw "Unexpected quota response format." }
  Write-Host "Quota response:"
  Write-Host ($quota | ConvertTo-Json -Depth 10)
  if (@($quota.accounts).Count -eq 0) { Write-Warning "Bridge is running, but no provider quota is available yet. Check /health for provider errors." }
} catch {
  throw "Bridge started, but quota verification failed: $($_.Exception.Message) Check $installDir\bridge.log"
}
