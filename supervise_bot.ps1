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
#                        it (node ONLY - never any other process), WAIT for
#                        the port to actually clear (v2: the 09:13 relaunch
#                        aborted because Stop-Process is async and netstat
#                        still showed the dying listener), then relaunch via
#                        start_bot_detached.ps1 with its output CAPTURED into
#                        supervisor.log (v2: a silent ABORT was invisible),
#                        then WAIT up to 120 s for the new bot to bind.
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

function Wait-PortFree([int]$maxSeconds) {
    for ($i = 0; $i -lt $maxSeconds; $i++) {
        if (-not (Get-PortOwner)) { return $true }
        Start-Sleep -Seconds 1
    }
    return $false
}

function Wait-PortHealthy([int]$maxSeconds) {
    for ($i = 0; $i -lt $maxSeconds; $i += 5) {
        if (Test-Healthy) { return $true }
        Start-Sleep -Seconds 5
    }
    return $false
}

function Start-Bot {
    # v3: the launcher runs DETACHED with stdout to a file. Calling it via
    # `& powershell @detached 2>&1 | Out-String` once BLOCKED for 13 minutes
    # in the S4U task context (relaunch logged 09:27:11, "launcher said"
    # 09:40:05) - the supervisor must never depend on a child pipe closing.
    $detached = Join-Path $repo 'start_bot_detached.ps1'
    $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $detached)
    if ($Live) { $argList += '-Live' }
    $launchOut = Join-Path $repo '.runtime\last_launch.txt'
    Remove-Item $launchOut -ErrorAction SilentlyContinue
    Start-Process powershell -WindowStyle Hidden -ArgumentList $argList -RedirectStandardOutput $launchOut
    if (Wait-PortHealthy 120) {
        SupLog ("bot is back UP (pid " + (Get-PortOwner) + ")")
        if (Test-Path $launchOut) {
            $txt = ((Get-Content $launchOut -Raw) -replace '\s+', ' ').Trim()
            if ($txt) { SupLog ("launcher said: $txt") }
        }
    } else {
        SupLog ("WARNING: bot did not become healthy within 120s - the 3-strike cycle will retry")
        if (Test-Path $launchOut) {
            $txt = ((Get-Content $launchOut -Raw) -replace '\s+', ' ').Trim()
            if ($txt) { SupLog ("launcher said: $txt") }
        }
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
                    if (-not (Wait-PortFree 15)) {
                        SupLog ("port $port still occupied 15s after kill - aborting this relaunch attempt")
                        Start-Sleep -Seconds 30
                        continue
                    }
                } elseif ($proc) {
                    SupLog ("port $port owned by NON-node process '$($proc.ProcessName)' - NOT killing, retrying in 60s")
                    Start-Sleep -Seconds 60
                    continue
                }
            }
            SupLog ("relaunching bot via start_bot_detached.ps1" + $(if ($Live) { ' -Live' } else { '' }))
            Start-Bot
            $fail = 0
            continue
        }
    }
    Start-Sleep -Seconds 30
}

