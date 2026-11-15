# supervise_bot.ps1 - PERMANENT bot supervisor (owner demand 2026-11-15:
# "permanently fix ... turned off again").
#
# WHY THIS EXISTS: the bot has "looked stopped" repeatedly. Root causes seen:
#   (a) a duplicate start in a console dies on the port guard (EADDRINUSE,
#       handled in dashboard_server.ts) and the console returns to the prompt
#       - looks dead, but the REAL instance was alive the whole time;
#   (b) a bot launched by an agent shell can die with its process tree.
# The fix is not another shell trick - it is Windows itself babysitting:
# a Scheduled Task ("PolymarketBotSupervisor", AtStartup + AtLogOn, S4U
# logon, no execution time limit, restarted by Task Scheduler if it ever
# exits, single-instance) runs THIS loop forever.
#
# Every 30 s: health-check http://localhost:<port>/dashboard.
#   healthy            -> nothing to do (heartbeat logged every ~10 min)
#   dead 3 checks in a row (>=90 s)
#                     -> if the port is held by a WEDGED node process, kill
#                        it (node ONLY - never any other process), then
#                        relaunch via start_bot_detached.ps1 (env merge,
#                        port guard, fresh logs).
#
# What this deliberately does NOT do: touch lane state (OPERATOR LAW), touch
# ENABLE_LIVE_TRADING beyond mechanically forwarding -Live (default PAPER),
# or kill anything that is not node.
param(
    [switch]$Live
)

$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent $MyInvocation.MyCommand.Definition
Set-Location -Path $repo
$port = if ($env:DASHBOARD_PORT) { $env:DASHBOARD_PORT } else { '3000' }
$supLog = Join-Path $repo '.runtime\supervisor.log'

function SupLog([string]$msg) {
    $ts = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
    Add-Content -Path $supLog -Value "[$ts] $msg"
}

function Get-PortOwner {
    $line = (netstat -ano | Select-String ":$port\s.*LISTENING") | Select-Object -First 1
    if (-not $line) { return $null }
    $ownerPid = ($line -split '\s+')[-1]
    if ($ownerPid -match '^\d+$') { return [int]$ownerPid }
    return $null
}

function Test-Healthy {
    try {
        $r = Invoke-WebRequest -Uri "http://localhost:$port/dashboard" -UseBasicParsing -TimeoutSec 8
        return ($r.StatusCode -eq 200)
    } catch {
        return $false
    }
}

SupLog ("supervisor started (pid $PID, port $port, LIVE=" + $(if ($Live) { 'true' } else { 'false' }) + ")")
$fail = 0
$beats = 0
while ($true) {
    if (Test-Healthy) {
        $fail = 0
        $beats++
        if ($beats -ge 20) {
            SupLog ("heartbeat: bot healthy (pid " + (Get-PortOwner) + ")")
            $beats = 0
        }
    } else {
        $fail++
        $owner = Get-PortOwner
        SupLog ("health check FAILED ($fail/3) - port owner: " + $(if ($owner) { "$owner" } else { 'none' }))
        if ($fail -ge 3) {
            if ($owner) {
                $proc = Get-Process -Id $owner -ErrorAction SilentlyContinue
                if ($proc -and $proc.ProcessName -eq 'node') {
                    SupLog ("killing wedged node bot pid $owner")
                    Stop-Process -Id $owner -Force -ErrorAction SilentlyContinue
                    Start-Sleep -Seconds 2
                } elseif ($proc) {
                    SupLog ("port $port owned by NON-node process '$($proc.ProcessName)' - NOT killing, retrying in 60s")
                    Start-Sleep -Seconds 60
                    continue
                }
            }
            SupLog ("relaunching bot via start_bot_detached.ps1" + $(if ($Live) { ' -Live' } else { '' }))
            $detached = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $repo 'start_bot_detached.ps1'))
            if ($Live) { $detached += '-Live' }
            & powershell @detached
            $fail = 0
            Start-Sleep -Seconds 20  # give the bot time to bind before re-checking
            continue
        }
    }
    Start-Sleep -Seconds 30
}
