$ErrorActionPreference = 'Stop'

$installer = Join-Path $PSScriptRoot 'install-windows.ps1'
$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($installer, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw ($parseErrors | Out-String) }
foreach ($name in @('Write-HiddenLauncher', 'Get-BridgeJson')) {
  $function = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
  if (-not $function) { throw "Missing installer function: $name" }
  Invoke-Expression $function.Extent.Text
}

$testDir = Join-Path ([System.IO.Path]::GetTempPath()) ('quota launcher ' + [char]0x6D4B + [char]0x8BD5 + ' ' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $testDir | Out-Null
$nodeExe = (Get-Command node -ErrorAction Stop).Source
$server = Join-Path $testDir 'server fixture.js'
$launcher = Join-Path $testDir 'start-hidden.vbs'
$marker = Join-Path $testDir 'started.json'
'require("fs").writeFileSync(require("path").join(__dirname, "started.json"), JSON.stringify({cwd: process.cwd()}));' | Set-Content -LiteralPath $server -Encoding UTF8
Write-HiddenLauncher -NodeExe $nodeExe -ServerPath $server -InstallDir $testDir -LauncherPath $launcher
& cscript.exe //nologo $launcher
if ($LASTEXITCODE -ne 0) { throw "VBS launcher failed: $LASTEXITCODE" }
if (-not (Test-Path -LiteralPath $marker)) { throw 'Node fixture did not run' }
$started = Get-Content -LiteralPath $marker -Raw -Encoding UTF8 | ConvertFrom-Json
if ($started.cwd -ne $testDir) { throw "Incorrect working directory: $($started.cwd)" }
Write-Host 'PASS: hidden launcher executes Node with spaces and Unicode paths'

'process.exit(23);' | Set-Content -LiteralPath $server -Encoding UTF8
& cscript.exe //nologo $launcher
if ($LASTEXITCODE -ne 23) { throw "Child exit code was lost: $LASTEXITCODE" }
Write-Host 'PASS: launcher propagates Node failures to Task Scheduler'

$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
$listener.Start()
$unusedPort = $listener.LocalEndpoint.Port
$listener.Stop()
$failed = $false
try { Get-BridgeJson -Uri "http://127.0.0.1:$unusedPort/health" -TimeoutMs 1000 | Out-Null } catch { $failed = $true }
if (-not $failed) { throw 'Connection failure was silently ignored' }
Write-Host 'PASS: endpoint connection failures throw'
Write-Host "Test artifacts: $testDir"
