param(
  [string]$DebianIp = "192.168.29.239",
  [int]$Port = 3000,
  [string]$PhoenixUrl = "http://localhost:6006",
  [int]$Days = 10,
  [int]$Limit = 500,
  [switch]$FullResync,
  [switch]$ExportJsonlOnly,
  [switch]$Watch,
  [int]$PollSeconds = 10
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$stateFile = Join-Path $repoRoot ".phoenix-sync-state.json"

function Sync-Once {
  $since = ""
  if (-not $FullResync -and (Test-Path $stateFile)) {
    try {
      $st = Get-Content $stateFile -Raw | ConvertFrom-Json
      if ($st.lastTs) { $since = [string]$st.lastTs }
    } catch {}
  }

  $base = "http://${DebianIp}:${Port}/api/ai/traces"
  $qs = "days=$Days&limit=$Limit"
  if ($since) { $qs += "&since=$([uri]::EscapeDataString($since))" }

  if ($ExportJsonlOnly) {
    $outFile = Join-Path $repoRoot "llm-traces-export.jsonl"
    Invoke-WebRequest -Uri "${base}?${qs}&format=jsonl" -OutFile $outFile -TimeoutSec 10
    Write-Host "[OK] Saved traces to $outFile" -ForegroundColor Green
    return
  }

  $rawJson = Invoke-RestMethod -Uri "${base}?${qs}&format=json" -TimeoutSec 10
  $count = [int]$rawJson.count
  if ($count -eq 0) {
    if (-not $Watch) { Write-Host "No new traces on Debian since last sync ($since)." -ForegroundColor Yellow }
    return
  }

  $pbBytes = (Invoke-WebRequest -Uri "${base}?${qs}&format=otlp-pb" -UseBasicParsing -TimeoutSec 15).Content

  try {
    $null = Invoke-WebRequest -Uri "${PhoenixUrl}/v1/traces" -Method Post -ContentType "application/x-protobuf" -Body $pbBytes -UseBasicParsing -TimeoutSec 10
  } catch {
    Write-Host "[ERR] Could not reach Arize Phoenix at $PhoenixUrl ($($_.Exception.Message))" -ForegroundColor Red
    Write-Host "Start Phoenix on this laptop first:" -ForegroundColor Cyan
    Write-Host "  .\scripts\start-phoenix.ps1" -ForegroundColor White
    throw $_
  }

  $latestTs = ($rawJson.traces | Select-Object -Last 1).ts
  if ($latestTs) {
    @{ lastTs = $latestTs; syncedAt = (Get-Date).ToString("o"); project = "trading-agent" } | ConvertTo-Json | Set-Content -Path $stateFile -Encoding UTF8
  }
  Write-Host ("[{0}] [OK] Pushed {1} trace(s) to Arize Phoenix (project: trading-agent) at {2}" -f (Get-Date -Format "HH:mm:ss"), $count, $PhoenixUrl) -ForegroundColor Green
}

if ($Watch) {
  Write-Host "[WATCH] Streaming http://${DebianIp}:${Port}/api/ai/traces -> Phoenix (project: trading-agent) every ${PollSeconds}s (Ctrl+C to stop)..." -ForegroundColor Cyan
  while ($true) {
    try { Sync-Once } catch { Write-Host "Sync warning: $($_.Exception.Message)" -ForegroundColor Yellow }
    Start-Sleep -Seconds $PollSeconds
  }
} else {
  Sync-Once
}
