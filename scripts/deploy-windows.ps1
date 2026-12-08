param(
  [string]$DebianIp = "192.168.29.239",
  [string]$DebianUser = ""
)

$ErrorActionPreference = "Stop"
if (-not $DebianUser) {
  $DebianUser = Read-Host "Enter Debian username (from 'whoami' on Debian)"
}
if (-not $DebianUser) { throw "Debian username is required." }

$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $repoRoot

Write-Host "=== 1. Setting up SSH key for passwordless deploy ===" -ForegroundColor Cyan
$sshDir = Join-Path $env:USERPROFILE ".ssh"
$keyPath = Join-Path $sshDir "id_ed25519"
if (-not (Test-Path $sshDir)) { New-Item -ItemType Directory -Path $sshDir | Out-Null }
if (-not (Test-Path $keyPath)) {
  ssh-keygen -t ed25519 -N '""' -f $keyPath
}
$pubKey = (Get-Content "$keyPath.pub" -Raw).Trim()
ssh "$DebianUser@$DebianIp" "mkdir -p ~/.ssh && grep -qxF '$pubKey' ~/.ssh/authorized_keys 2>/dev/null || echo '$pubKey' >> ~/.ssh/authorized_keys"

Write-Host "=== 2. Copying data/ state, keys, journal & ledger to Debian ===" -ForegroundColor Cyan
if (Test-Path "data") {
  scp -r "data\*" "${DebianUser}@${DebianIp}:~/trading-agents/data/"
}

Write-Host "=== 3. Configuring Git remote & post-commit auto-ship hook ===" -ForegroundColor Cyan
git branch -M main
$remoteUrl = "ssh://${DebianUser}@${DebianIp}/home/${DebianUser}/trading-agents.git"
$existing = git remote 2>$null
if ($existing -contains "debian") {
  git remote set-url debian $remoteUrl
} else {
  git remote add debian $remoteUrl
}

$hookPath = Join-Path $repoRoot ".git\hooks\post-commit"
@"
#!/bin/sh
echo "🐳 Auto-shipping commit to Debian Docker ($DebianIp)..."
git push debian main
"@ | Set-Content -Path $hookPath -Encoding Ascii -NoNewline

Write-Host "=== 4. Committing & shipping Docker container to Debian ===" -ForegroundColor Cyan
git add -A
$status = git status --porcelain
if ($status) {
  git commit -m "Deploy Docker trading-agent to Debian LAN"
} else {
  git push -u debian main
}

Write-Host ""
Write-Host "✅ Deployed! Dashboard URL: http://${DebianIp}:3000" -ForegroundColor Green
Write-Host "   Every future 'git commit' on Windows will auto-build & restart Docker on Debian."
