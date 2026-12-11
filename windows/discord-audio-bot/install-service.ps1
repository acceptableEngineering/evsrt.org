# Install discord-audio-bot as a Windows service with NSSM (auto-start, auto-restart, rotating log).
# Run from an elevated PowerShell in this folder:
#   powershell -ExecutionPolicy Bypass -File .\install-service.ps1
# Re-running it updates the existing service. Remove with: nssm remove DiscordAudioBot confirm
param(
    [string]$ServiceName = "DiscordAudioBot",
    [string]$Config = "config.yaml"
)
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
$nssm = (Get-Command nssm -ErrorAction SilentlyContinue).Source
if (-not $node) { throw "node not found on PATH (winget install OpenJS.NodeJS.LTS)" }
if (-not $nssm) { throw "nssm not found on PATH (winget install NSSM.NSSM)" }
if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) { Write-Warning "ffmpeg not on PATH; set defaults.ffmpeg in the config to its full path" }
if (-not (Test-Path (Join-Path $here $Config))) { throw "$Config not found in $here (copy config.example.yaml)" }
if (-not (Test-Path (Join-Path $here "node_modules"))) { throw "run 'npm ci' in $here first" }

$logs = Join-Path $here "logs"
New-Item -ItemType Directory -Force -Path $logs | Out-Null
$log = Join-Path $logs "bot.log"

if (-not (Get-Service $ServiceName -ErrorAction SilentlyContinue)) {
    & $nssm install $ServiceName $node | Out-Null
}
& $nssm set $ServiceName Application $node | Out-Null
& $nssm set $ServiceName AppParameters "bot.js `"$Config`"" | Out-Null
& $nssm set $ServiceName AppDirectory $here | Out-Null
& $nssm set $ServiceName DisplayName "Discord Audio Bot" | Out-Null
& $nssm set $ServiceName Description "Streams audio devices into Discord voice channels (evsrt.org/windows/discord-audio-bot)" | Out-Null
& $nssm set $ServiceName Start SERVICE_AUTO_START | Out-Null
& $nssm set $ServiceName AppStdout $log | Out-Null
& $nssm set $ServiceName AppStderr $log | Out-Null
& $nssm set $ServiceName AppRotateFiles 1 | Out-Null
& $nssm set $ServiceName AppRotateOnline 1 | Out-Null
& $nssm set $ServiceName AppRotateBytes 10485760 | Out-Null
& $nssm set $ServiceName AppExit Default Restart | Out-Null
& $nssm set $ServiceName AppRestartDelay 10000 | Out-Null
& $nssm set $ServiceName AppStopMethodConsole 5000 | Out-Null   # Ctrl+C first so bots leave voice cleanly

if ((Get-Service $ServiceName).Status -eq "Running") { Restart-Service $ServiceName } else { Start-Service $ServiceName }
Start-Sleep -Seconds 3
Get-Service $ServiceName | Format-Table -AutoSize Name, Status, StartType
Write-Host "Log: $log"
