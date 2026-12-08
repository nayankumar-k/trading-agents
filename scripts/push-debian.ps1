param(
  [string]$Message = "Deploy to Debian",
  [string]$DebianIp = "192.168.29.239",
  [int]$Port = 3000,
  [switch]$SkipTests
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $repoRoot

if (-not $SkipTests) {
  Write-Host "=== 1. Running local tests ===" -ForegroundColor Cyan
  npm test
  if ($LASTEXITCODE -ne 0) { throw "Tests failed. Aborting deploy." }
}

Write-Host "=== 2. Pushing latest code to Debian ($DebianIp) ===" -ForegroundColor Cyan
$dirty = git status --porcelain
if ($dirty) {
  git add -A
  git commit -m $Message
  if ($LASTEXITCODE -ne 0) { throw "git commit/push failed." }
} else {
  git push debian main
  if ($LASTEXITCODE -ne 0) { throw "git push debian main failed." }
}

$baseUrl = "http://${DebianIp}:${Port}"
Write-Host "=== 3. Waiting for Debian API ($baseUrl) ===" -ForegroundColor Cyan
$ready = $false
for ($i = 0; $i -lt 15; $i++) {
  try {
    $null = Invoke-RestMethod -Uri "$baseUrl/api/status" -TimeoutSec 3
    $ready = $true
    break
  } catch {
    Start-Sleep -Seconds 2
  }
}
if (-not $ready) { throw "Timed out waiting for $baseUrl/api/status" }

Write-Host "=== 4. Verifying live Debian API endpoints ===" -ForegroundColor Cyan
$st = Invoke-RestMethod -Uri "$baseUrl/api/status" -TimeoutSec 5
Write-Host ("  GET  /api/status      -> OK | equity={0} paused={1} dryRun={2} ai={3}" -f $st.equity, $st.paused, $st.dryRun, $st.ai.model) -ForegroundColor Green

$ai = Invoke-RestMethod -Uri "$baseUrl/api/ai/status" -TimeoutSec 5
Write-Host ("  GET  /api/ai/status   -> OK | ok={0} provider={1} model={2} hasGemini={3}" -f $ai.ok, $ai.provider, $ai.activeModel, $ai.hasGeminiKey) -ForegroundColor Green

$c1 = Invoke-RestMethod -Uri "$baseUrl/api/agent/cycle" -Method Post -ContentType "application/json" -Body "{}" -TimeoutSec 5
Write-Host ("  POST /api/agent/cycle -> OK | started={0}" -f $c1.started) -ForegroundColor Green

$c2 = Invoke-RestMethod -Uri "$baseUrl/api/cycle" -Method Post -ContentType "application/json" -Body "{}" -TimeoutSec 5
Write-Host ("  POST /api/cycle       -> OK | started={0}" -f $c2.started) -ForegroundColor Green

Write-Host ""
Write-Host "✅ Live on Debian: $baseUrl" -ForegroundColor Green
