param(
  [int]$Port = 6006
)

$ErrorActionPreference = "Stop"
$env:PHOENIX_HOST = "0.0.0.0"
$env:PHOENIX_PORT = "$Port"

Write-Host "🔥 Starting Arize Phoenix on 0.0.0.0:$Port (LAN URL: http://192.168.29.200:$Port)..." -ForegroundColor Cyan
Write-Host "   OTLP receiver: http://192.168.29.200:$Port/v1/traces" -ForegroundColor Green
Write-Host "   Note: If Debian cannot reach port $Port, allow it once in Windows Firewall (Admin PowerShell):" -ForegroundColor Yellow
Write-Host "   New-NetFirewallRule -DisplayName 'Arize Phoenix LAN' -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow" -ForegroundColor Gray

python -m phoenix.server.main serve
