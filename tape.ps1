# POLYMARKET TAPE - event-driven terminal feed for this bot.
#
# Shape copied from the Kai books (KAI_UI_HANDOFF.md sections 5.6 and 7), pointed
# at this repo's server:
#   * LIVE SECTION - one line per EVENT, chronological: ENTER / EXIT fills,
#     risk rejections, wallet+engine lifecycle, order failures, and operational
#     truth (SERVER DOWN / SLOW / RESTARTED). Every line is [HH:mm:ss][DRY].
#   * HOURLY SECTION - all periodic status bunched into ONE block at the local
#     top-of-the-hour (first block at startup): BAL / LANES / FILLS / WHALES /
#     LIMITER / QUIET. This is the operator's order: "put this in the hourly only,
#     not after each trade, its pollution."
#   * BALANCE PRINTS ONCE AN HOUR, never per trade.
#   * COLOUR LAW - green and red are MONEY ONLY (green = profit, always; red =
#     loss). Diagnostics are cyan/yellow/grey. ENTER is #FF7200, the operator's
#     pick, which survives on a terminal even though the LIVE web page bans orange.
#   * A balance that is not known prints '?', never $0.00. An unreadable number
#     is UNKNOWN, not ruin.
#
# Run:  .\tape.ps1                 # DRY book on :3000
#       .\tape.ps1 -Port 3002 -Tag LIVE
#       .\tape.ps1 -Once           # print the hourly report once and exit
#
# Read-only: this script only GETs from the dashboard. It never places an order,
# never touches a lane, and never writes to the bot's state.
param(
  [int]$Port = 3000,
  [string]$Tag = 'DRY',
  [int]$PollSec = 4,
  [switch]$Once
)

$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'   # no blue "Reading web response" popup
$Cfg = @{ Tag = $Tag; Port = $Port }
$Base = "http://127.0.0.1:$($Cfg.Port)"

# ── Colour plumbing ───────────────────────────────────────────────────────────
# True 24-bit orange needs VT, which Windows Terminal has and conhost may not.
# Three paths, same as the Kai tape: truecolor -> plain Yellow -> still print
# the line rather than lose it.
$script:ESC = [char]27
$script:VT_ON = $false
try {
  $sig = '[DllImport("kernel32.dll")] public static extern IntPtr GetStdHandle(int h);' +
         '[DllImport("kernel32.dll")] public static extern bool GetConsoleMode(IntPtr h, out uint m);' +
         '[DllImport("kernel32.dll")] public static extern bool SetConsoleMode(IntPtr h, uint m);'
  $vt = Add-Type -MemberDefinition $sig -Name 'TapeVT' -Namespace 'PolyTape' -PassThru -ErrorAction Stop
  $hOut = $vt::GetStdHandle(-11)
  $mode = [uint32]0
  if ($vt::GetConsoleMode($hOut, [ref]$mode)) {
    # 0x0004 = ENABLE_VIRTUAL_TERMINAL_PROCESSING
    $script:VT_ON = [bool]$vt::SetConsoleMode($hOut, ($mode -bor 0x0004))
  }
} catch { $script:VT_ON = $false }
$script:ORANGE = "$($script:ESC)[38;2;255;114;0m"   # #FF7200
$script:RESET = "$($script:ESC)[0m"

function Stamp { "[{0}][{1}] " -f (Get-Date -Format 'HH:mm:ss'), $Cfg.Tag }

# The bot's console messages carry real typography - a multiplication sign in
# "x6 @ $0.22", em dashes, curly quotes. A legacy console code page cannot render
# them and the line turns to mush ("x6" showed up as "A?6" in a redirected run),
# so transliterate to ASCII on the way out. Decoration is lost; meaning is not.
function Sanitize([string]$s) {
  if (-not $s) { return $s }
  $s = $s.Replace([char]0x00D7, 'x').Replace([char]0x2014, '-').Replace([char]0x2013, '-')
  $s = $s.Replace([char]0x2018, "'").Replace([char]0x2019, "'").Replace([char]0x201C, '"').Replace([char]0x201D, '"')
  $s = $s.Replace([char]0x2026, '...').Replace([char]0x2192, '->').Replace([char]0x2265, '>=').Replace([char]0x2264, '<=')
  return ([regex]::Replace($s, '[^\x09\x20-\x7E]', '?'))
}

function Line([string]$color, [string]$text) {
  Write-Host (Stamp) -NoNewline -ForegroundColor DarkGray
  Write-Host (Sanitize $text) -ForegroundColor $color
}

function LineOrange([string]$text) {
  $text = Sanitize $text
  if ($script:VT_ON) { Write-Host ((Stamp) + $script:ORANGE + $text + $script:RESET) }
  else { Write-Host ((Stamp) + $text) -ForegroundColor Yellow }
}

# Periodic status goes in here, never straight to the screen. Flushed once an
# hour (and once at startup) as one block, so the live section stays readable.
$script:hourlyBuffer = [System.Collections.Generic.List[object]]::new()
function HourLine([string]$color, [string]$text) {
  $script:hourlyBuffer.Add([pscustomobject]@{ color = $color; text = $text })
}

function J([string]$path) {
  # Read the RAW WIRE BYTES and decode them as UTF-8 here, deliberately not via
  # Invoke-WebRequest: PowerShell 5.1 decodes a charset-less application/json
  # body as Latin-1 and then hands back a RE-ENCODED stream, so a "decode it as
  # UTF-8 myself" step on top of that double-decodes. That is exactly how the
  # bot's multiply sign (U+00D7, "x6 shares") reached this tape as two
  # replacement characters and printed "??6". HttpWebRequest gives real bytes.
  $req = $null
  try {
    $req = [System.Net.HttpWebRequest]::Create($Base + $path)
    $req.Method = 'GET'
    $req.Timeout = 15000
    $req.ReadWriteTimeout = 15000
    $req.UserAgent = 'polymarket-tape'
    $resp = $req.GetResponse()
    try {
      $ms = New-Object System.IO.MemoryStream
      $resp.GetResponseStream().CopyTo($ms)
      $bytes = $ms.ToArray()
    } finally { $resp.Close() }
    if (-not $bytes -or $bytes.Length -eq 0) { return $null }
    $text = [System.Text.Encoding]::UTF8.GetString($bytes)
    if (-not $text.Trim()) { return $null }
    return ($text | ConvertFrom-Json)
  } catch { return $null }
  finally { if ($req) { try { $req.Abort() } catch { } } }
}

# TRUE liveness: a REFUSED TCP connect is the only proof the server is down.
# A slow answer means a busy event loop - the server is ALIVE, just busy.
function Test-PortRefused([int]$p) {
  $c = New-Object System.Net.Sockets.TcpClient
  try { $c.Connect('127.0.0.1', $p); return $false }
  catch {
    $ex = $_.Exception
    if ($ex.InnerException) { $ex = $ex.InnerException }
    if ($ex -is [System.Net.Sockets.SocketException]) { return ($ex.SocketErrorCode -eq 'ConnectionRefused') }
    return $false
  } finally { try { $c.Close() } catch { } }
}

function Money([object]$v, [string]$sign = '$') {
  if ($null -eq $v) { return '?' }          # UNKNOWN is not $0.00
  return ('{0}{1:N2}' -f $sign, [double]$v)
}

function PnlColour([double]$v) {
  if ($v -gt 0) { return 'Green' }
  if ($v -lt 0) { return 'Red' }
  return 'Gray'
}

function PnlText([object]$v) {
  if ($null -eq $v) { return '?' }
  return ('{0}{1:N2}' -f ($(if ([double]$v -ge 0) { '+' } else { '-' })), [Math]::Abs([double]$v))
}

# ── Hourly report ─────────────────────────────────────────────────────────────
# Everything periodic. Built from one /api/data + one /api/trades/all per hour,
# so the tape adds no measurable load (those are the two heaviest endpoints).
$script:lastHour = @{ equity = $null; trades = $null; volume = $null; pnl = $null }

function BuildHourlyReport {
  $d = J '/api/data'
  if (-not $d) {
    HourLine 'Red' 'BAL    ? - /api/data did not answer (server busy or down)'
    return
  }

  # ── PAPER money, reconciled ──────────────────────────────────────────────────
  # The dashboard headlines "Paper Capital (simulated) $350". That is the money
  # ALLOCATED to the non-copy paper lanes — not cash sitting around — and the two
  # numbers only look contradictory when nobody reconciles them. So reconcile:
  #   cash (availableBalance) + positions (size x avgPrice) + unrealized = equity
  # Every figure is read from /api/data; nothing is re-derived or invented.
  $paperW = @($d.wallets | Where-Object { $_.mode -eq 'PAPER' -and $_.strategy -ne 'copy_trade' })
  $cash = 0.0
  $basis = 0.0
  $alloc = 0.0
  foreach ($w in $paperW) {
    $cash += [double]$w.availableBalance
    $alloc += [double]$w.capitalAllocated
    foreach ($p in @($w.openPositions)) { $basis += [double]$p.size * [double]$p.avgPrice }
  }
  $rez = [double]$d.paperRealizedPnl
  $unr = [double]$d.paperUnrealizedPnl
  $equity = $cash + $basis + $unr
  $deltaTxt = ''
  $deltaCol = 'Gray'
  if ($null -ne $script:lastHour.equity) {
    $delta = $equity - [double]$script:lastHour.equity
    $deltaTxt = ' | hour ' + (PnlText $delta)
    $deltaCol = PnlColour $delta
  }
  HourLine $deltaCol ("BAL    paper cash {0} + positions {1} = equity {2} | realized {3} unreal {4} | allocated {5} over {6} lanes{7}" -f `
      (Money $cash), (Money $basis), (Money $equity), (PnlText $rez), (PnlText $unr), (Money $alloc), $paperW.Count, $deltaTxt)

  # ── REAL money, counted ONCE ─────────────────────────────────────────────────
  # Every LIVE wallet shares ONE polymarket.us account and the exchange reports the
  # SAME balance to each of them. Summing per wallet multiplies the account by the
  # number of lanes — that is how this tape once printed "$0.08" for an account
  # holding 2 cents. Account wallets are separate accounts (one per account, by
  # construction); a lane is a slice of an account and never separate money.
  $accts = @($d.wallets | Where-Object { $_.mode -eq 'LIVE' })
  $lanes = @($d.wallets | Where-Object { $_.mode -eq 'LIVE_LANE' })
  if ($accts.Count -gt 0 -or $lanes.Count -gt 0) {
    $acctUsd = $null
    if ($null -ne $d.liveAccountUsd) {
      # Server-computed account truth (one field, one meaning, used by the page too).
      $acctUsd = [double]$d.liveAccountUsd
    } elseif (@($accts | Where-Object { $null -ne $_.exchangeUsd }).Count -gt 0) {
      # Older server without the field: LIVE account wallets only, never lanes.
      $acctUsd = (@($accts | Where-Object { $null -ne $_.exchangeUsd }) | Measure-Object -Property exchangeUsd -Sum).Sum
    }
    $txt = 'LIVE   account ' + (Money $acctUsd) + ' (exchange truth, ' + $accts.Count + ' account(s) — not per-lane)'
    if ($lanes.Count -gt 0) {
      $lb = 0.0
      $lc = 0.0
      foreach ($w in $lanes) { $lb += [double]$w.capitalAllocated; $lc += [double]$w.availableBalance }
      $txt += ' | ' + $lanes.Count + ' lane(s) allotted ' + (Money $lb) + ', lane cash ' + (Money $lc)
    }
    $col = 'DarkGray'
    if ($null -ne $acctUsd -and [double]$acctUsd -gt 0) { $col = 'Yellow' }
    HourLine $col $txt
  }

  # Lanes / wallets
  $paused = @($d.wallets | Where-Object { $_.paused }).Count
  $paper = @($d.wallets | Where-Object { $_.mode -eq 'PAPER' }).Count
  $liveN = @($d.wallets | Where-Object { $_.mode -eq 'LIVE' }).Count
  $laneN = @($d.wallets | Where-Object { $_.mode -eq 'LIVE_LANE' }).Count
  $openN = @($d.wallets | ForEach-Object { $_.openPositions } | Where-Object { $_.size -gt 0 }).Count
  HourLine 'DarkCyan' ("LANES  {0}/{1} running | {2} paused | PAPER {3} LIVE {4} LANE {5} | open positions {6}" -f `
      $d.activeWallets, $d.totalWallets, $paused, $paper, $liveN, $laneN, $openN)

  # Fills - from the server's own ledger summary, with hour-over-hour deltas.
  $t = J '/api/trades/all'
  if ($t -and $t.summary) {
    $s = $t.summary
    $dTrades = ''; $dVol = ''; $dPnl = ''
    if ($null -ne $script:lastHour.trades) {
      $dTrades = ' (+' + ([int]$s.totalTrades - [int]$script:lastHour.trades) + ')'
      $dVol = ' (+' + (Money ([double]$s.totalVolume - [double]$script:lastHour.volume)) + ')'
      $dPnlCol = PnlColour ([double]$s.totalRealizedPnl - [double]$script:lastHour.pnl)
    }
    $pnlCol = PnlColour ([double]$s.totalRealizedPnl)
    HourLine $pnlCol ("FILLS  {0} trades{1} | volume {2}{3} | W {4} L {5} | realized {6}" -f `
        $s.totalTrades, $dTrades, (Money $s.totalVolume), $dVol, $s.winCount, $s.lossCount, (PnlText $s.totalRealizedPnl))
    $script:lastHour.trades = $s.totalTrades
    $script:lastHour.volume = $s.totalVolume
    $script:lastHour.pnl = $s.totalRealizedPnl
  } else {
    HourLine 'Red' 'FILLS  ? - /api/trades/all did not answer'
  }

  # Whale scanner (the thing that wedges the event loop when it stalls).
  $w = J '/api/whales/scanner/state'
  if ($w) {
    $col = 'DarkCyan'
    if ($w.lastError) { $col = 'Yellow' }
    $errTxt = if ($w.lastError) { $w.lastError } else { 'none' }
    $discovered = [double]($w.totalMarketsDiscovered)
    if ($discovered -le 0) {
      # Right after a restart the scanner knows how many markets it has touched but
      # has no denominator yet. "4/0 mkts" is not a fact anyone can act on.
      HourLine $col ("WHALES {0} | warming up - {1} market(s) seen, no batch yet | err {2}" -f $w.status, $w.marketsScanned, $errTxt)
    } else {
      $prog = if ($null -ne $w.scanProgress) { '{0:N1}%' -f [double]$w.scanProgress } else { '?' }
      HourLine $col ("WHALES {0} | scan {1} {2}/{3} mkts | qualified {4} promoted {5} | batch {6} | err {7}" -f `
          $w.status, $prog, $w.marketsScanned, $w.totalMarketsDiscovered, $w.qualifiedCount, $w.whalesPromoted, $w.batchNumber, $errTxt)
    }
  } else {
    HourLine 'Yellow' 'WHALES ? - scanner state unavailable'
  }

  # Data-API rate limiter: the quiet cause of "why is nothing scanning".
  $l = J '/api/data-api-limiter'
  if ($l) {
    HourLine 'DarkGray' ("LIMIT  {0:N1} rps | tokens {1:N2}/{2} | penalty {3}" -f `
        [double]$l.rps, [double]$l.tokens, $l.burst, $(if ([double]$l.penaltyUntilInMs -gt 0) { ('ACTIVE ' + [int]$l.penaltyUntilInMs + 'ms') } else { 'none' }))
  }

  # THE BRAIN: one model, continuous. An OFFLINE brain is reported with its
  # reason, never as a silent zero - a missing brain is exactly why an
  # ai_forecast lane would stop trading, and that must be visible here.
  $b = J '/api/brain'
  if ($b) {
    if ($b.enabled) {
      $bCol = 'DarkCyan'
      if ([int]$b.calls -gt 0 -and [int]$b.failed -ge [int]$b.calls) { $bCol = 'Yellow' }
      $bTxt = "BRAIN  {0}:{1} | calls {2} ok {3} failed {4} | cached {5} pending {6}" -f `
        $b.provider, $b.model, [int]$b.calls, [int]$b.ok, [int]$b.failed, [int]$b.cached, [int]$b.pending
      if ($b.lastError) {
        $errTxt = [string]$b.lastError
        $bTxt += ' | last: ' + $errTxt.Substring(0, [Math]::Min(70, $errTxt.Length))
      }
      HourLine $bCol $bTxt
    } else {
      HourLine 'Yellow' ("BRAIN  OFF - {0}" -f $(if ($b.reason) { $b.reason } else { 'disabled' }))
    }
  }

  # What the live section deliberately swallowed, so silence is never mistaken
  # for "nothing is happening".
  if ($script:suppressed.Count -gt 0) {
    $parts = $script:suppressed.GetEnumerator() | Sort-Object Name | ForEach-Object { "$($_.Key) $($_.Value)" }
    HourLine 'DarkGray' ('QUIET  suppressed since last report: ' + ($parts -join ' | '))
    $script:suppressed.Clear()
  }

  $script:lastHour.equity = $equity
}

function FlushHourly([switch]$First) {
  $now = Get-Date -Format 'HH:mm'
  $label = if ($First) { "HOURLY REPORT (startup)" } else { "HOURLY REPORT" }
  Write-Host ''
  Write-Host ("==== $label - $($Cfg.Tag) book, :$($Cfg.Port), $now ====") -ForegroundColor White
  foreach ($l in $script:hourlyBuffer) { Line $l.color $l.text }
  Write-Host ('==== end of report ' + ('=' * 40)) -ForegroundColor DarkGray
  Write-Host ''
  $script:hourlyBuffer.Clear()
}

# ── Exit P&L ──────────────────────────────────────────────────────────────────
# An exit fill reports price and size but NOT the realised result. Rather than
# re-derive P&L here (two accountants, one book), ask the server's own ledger -
# the same rows the dashboard prints - and colour the line from that. Cached for
# 5s so a burst of exits costs one request, not one each.
$script:tradeCache = @{ at = [datetime]::MinValue; map = @{} }

function Get-SellTrade([string]$walletId, [string]$marketId) {
  if (((Get-Date) - $script:tradeCache.at).TotalSeconds -ge 5) {
    $t = J '/api/trades/all'
    $map = @{}
    if ($t -and $t.trades) {
      foreach ($tr in $t.trades) {
        if ($tr.side -ne 'SELL') { continue }
        $k = "$($tr.walletId)|$($tr.marketId)"
        if (-not $map.ContainsKey($k) -or [long]$tr.timestamp -gt [long]$map[$k].timestamp) { $map[$k] = $tr }
      }
    }
    $script:tradeCache = @{ at = (Get-Date); map = $map }
  }
  return $script:tradeCache.map["$walletId|$marketId"]
}

function ShortId([string]$id) {
  if (-not $id) { return '?' }
  if ($id.Length -le 16) { return $id }
  return ('..' + $id.Substring($id.Length - 12))
}

function FillLine($e) {
  $x = $e.data
  if (-not $x) { return }
  $side = [string]$x.side
  $wid = [string]$x.walletId
  $mid = [string]$x.marketId
  $px = [double]$x.price
  $sz = [double]$x.size
  $fee = [double]$x.fee
  $strat = ''
  if ($x.strategy) { $strat = [string]$x.strategy }
  elseif ($e.message -match '^\[([^\]]+)\]') { $strat = $Matches[1] }
  else { $strat = '?' }

  if ($side -eq 'BUY') {
    LineOrange ("ENTER  [{0}] {1} {2} x{3} @ {4:N4} = {5} fee {6} [{7}]" -f `
        $strat, (ShortId $mid), $x.outcome, $sz, $px, (Money ($px * $sz)), (Money $fee), $wid)
    return
  }

  # SELL - a realised outcome. The colour comes from the ledger, never guessed.
  $tr = Get-SellTrade $wid $mid
  $fresh = if ($tr) { [long]$tr.timestamp -ge ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - 600000) } else { $false }
  if ($fresh) {
    $pnl = [double]$tr.realizedPnl
    Line (PnlColour $pnl) ("EXIT   [{0}] {1} {2} x{3} @ {4:N4} pnl {5} | bal {6} [{7}]" -f `
        $strat, (ShortId $mid), $x.outcome, $sz, $px, (PnlText $pnl), (Money $tr.balanceAfter), $wid)
  } else {
    # No ledger row yet (still settling). Say nothing about money rather than lie.
    Line 'DarkCyan' ("EXIT   [{0}] {1} {2} x{3} @ {4:N4} fee {5} | pnl pending [{6}]" -f `
        $strat, (ShortId $mid), $x.outcome, $sz, $px, (Money $fee), $wid)
  }
}

# ── Main ──────────────────────────────────────────────────────────────────────
Write-Host ("==== POLYMARKET TAPE - {0} book on :{1} (Ctrl+C stops the TAPE only) ====" -f $Cfg.Tag, $Cfg.Port) -ForegroundColor White
Write-Host ("     read-only feed. Real orders place only when ENABLE_LIVE_TRADING=true AND POLYMARKET_DRY_RUN=false (AGENTS.md);") -ForegroundColor DarkGray
Write-Host ("     the [{0}] tag below names WHICH BOOK this tape watches. This folder is also fenced in code: BOOK_MODE=DRY" -f $Cfg.Tag) -ForegroundColor DarkGray
Write-Host ("     refuses to boot a config carrying live wallets AND refuses to send a live order at all (src/core/book_mode.ts).") -ForegroundColor DarkGray

# Seed: never replay history on startup. Whatever is already in the ring buffer
# happened before the operator sat down.
$seed = J '/api/console/logs?limit=200'
$seedOk = [bool]$seed
$lastLogId = 0
if ($seedOk) { foreach ($e in $seed) { if ([long]$e.id -gt $lastLogId) { $lastLogId = [long]$e.id } } }
$script:suppressed = @{}
$seenAt = @{}          # normalised message -> last printed (throttles repetitive warnings)
$serverUp = $null
$restarts = 0
$lastHourReported = -1

BuildHourlyReport
FlushHourly -First

if ($Once) { exit 0 }

if ($seedOk) {
  Line 'DarkGray' ("tape attached at event #{0} - history not replayed, watching for new events" -f $lastLogId)
} else {
  Line 'Yellow' 'seed skipped - the server was busy at startup. The FIRST successful poll sets the mark instead of replaying history.'
}
Write-Host ''

while ($true) {
  $curHour = (Get-Date).Hour
  if ($curHour -ne $lastHourReported) {
    if ($lastHourReported -ge 0) { BuildHourlyReport; FlushHourly }
    $lastHourReported = $curHour
  }

  # ── liveness: a REFUSED connect is DOWN, a slow answer is ALIVE but busy ──
  if (Test-PortRefused $Cfg.Port) {
    if ($serverUp -ne $false) {
      Line 'Red' ("SERVER DOWN - nothing is listening on :{0}. The supervisor relaunches within ~2 min; a duplicate start elsewhere is harmless." -f $Cfg.Port)
      $serverUp = $false
    }
    Start-Sleep -Seconds $PollSec
    continue
  }
  if ($serverUp -eq $false) { Line 'Green' 'SERVER UP - listening again' }
  $serverUp = $true

  $sw = [Diagnostics.Stopwatch]::StartNew()
  $logs = J '/api/console/logs?limit=200'
  $sw.Stop()
  if (-not $logs) {
    if ($sw.Elapsed.TotalSeconds -ge 10) {
      Line 'Yellow' ("SERVER SLOW - port open, but /api/console/logs never answered ({0:N0}s). Busy event loop, not down." -f $sw.Elapsed.TotalSeconds)
    }
    Start-Sleep -Seconds $PollSec
    continue
  }

  $maxId = 0
  foreach ($e in $logs) { if ([long]$e.id -gt $maxId) { $maxId = [long]$e.id } }

  # First good poll after a failed seed: mark, don't replay. Otherwise the
  # operator's first screen is 200 old lines that happened before they sat down.
  if (-not $seedOk) {
    $seedOk = $true
    $lastLogId = $maxId
    Line 'DarkGray' ("tape attached at event #{0} - history not replayed, watching for new events" -f $lastLogId)
    Start-Sleep -Seconds $PollSec
    continue
  }

  # A ring buffer that went BACKWARDS is a new process: log ids restart at 1.
  if ($maxId -lt $lastLogId) {
    $restarts++
    Line 'Magenta' ("SERVER RESTARTED - log ring reset (restart #{0} seen by this tape). Lanes restore from wallets.db, PAUSE choices included." -f $restarts)
    $lastLogId = 0
  }

  foreach ($e in ($logs | Where-Object { [long]$_.id -gt $lastLogId } | Sort-Object { [long]$_.id })) {
    $lastLogId = [long]$e.id
    $cat = [string]$e.category
    $lvl = [string]$e.level
    $msg = [string]$e.message

    if ($cat -eq 'FILL') { FillLine $e; continue }

    # Problems, operator actions and lifecycle news print immediately. Routine
    # chatter (SIGNAL / SCAN / ORDER sizing / no-fill / DEPTH drops) is COUNTED
    # and reported in the hourly QUIET line - a wall of "Generated 50 signal(s)"
    # is not information, it is noise that hides the one line that matters.
    $important = ($lvl -eq 'ERROR') -or ($cat -eq 'RISK') -or ($cat -eq 'WALLET') -or
                 ($cat -eq 'ENGINE') -or ($cat -eq 'SYSTEM') -or ($cat -eq 'ERROR')
    if (-not $important) {
      if (-not $script:suppressed.ContainsKey($cat)) { $script:suppressed[$cat] = 0 }
      $script:suppressed[$cat]++
      continue
    }

    # The same warning every tick is one fact, not fifty lines. Key on the
    # message with its numbers masked, so "x6 @ $0.22" and "x1 @ $0.46" collapse.
    $key = $cat + '|' + ([regex]::Replace($msg, '\d+', '#'))
    $now = Get-Date
    if ($seenAt.ContainsKey($key) -and (($now - $seenAt[$key]).TotalSeconds -lt 60)) {
      if (-not $script:suppressed.ContainsKey($cat)) { $script:suppressed[$cat] = 0 }
      $script:suppressed[$cat]++
      continue
    }
    $seenAt[$key] = $now

    $color = switch ($lvl) {
      'ERROR'   { 'Red' }
      'WARN'    { 'Yellow' }
      'SUCCESS' { 'Green' }
      default   { 'Gray' }
    }
    if ($cat -eq 'RISK')   { $color = 'Yellow' }
    if ($cat -eq 'WALLET') { $color = 'DarkCyan' }
    Line $color ("{0,-6} {1}" -f $cat, $msg)
  }

  Start-Sleep -Seconds $PollSec
}

