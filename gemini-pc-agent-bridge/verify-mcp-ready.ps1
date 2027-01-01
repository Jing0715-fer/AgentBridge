$ErrorActionPreference = 'Stop'
$RootDir = Split-Path -Parent $PSScriptRoot
$Failed = 0

Write-Host "=== AgentBridge v3 MCP Readiness Check ===" -ForegroundColor Cyan

# 1. Check Node >= 22.5
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd -and (Test-Path "$env:LOCALAPPDATA\pi-node\current\node.exe")) {
  $env:PATH = "$env:LOCALAPPDATA\pi-node\current;$env:PATH"
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
}
if ($nodeCmd) {
  $ver = (& node -v).Trim()
  Write-Host "[OK] Node.js detected: $ver" -ForegroundColor Green
} else {
  Write-Host "[FAIL] Node.js (>= 22.5) not found in PATH" -ForegroundColor Red
  $Failed++
}

# 2. Check built MCP server & shim
$shimPath = Join-Path $RootDir "mcp-server.mjs"
$distMcp = Join-Path $RootDir "dist\mcp\mcp-server.js"
if ((Test-Path $shimPath) -and (Test-Path $distMcp)) {
  Write-Host "[OK] MCP server artifacts present ($distMcp)" -ForegroundColor Green
} else {
  Write-Host "[FAIL] Missing MCP server build. Run 'npm run build' in $RootDir" -ForegroundColor Red
  $Failed++
}

# 3. Check external MCP JSON syntax
$extJson = Join-Path $PSScriptRoot "agent-bridge-external-mcp.json"
try {
  $parsed = Get-Content $extJson -Raw | ConvertFrom-Json
  if ($parsed.agent_bridge.args -contains "collab_only") {
    Write-Host "[OK] External MCP config valid & locked to --profile collab_only" -ForegroundColor Green
  } else {
    Write-Host "[WARN] External MCP config does not specify --profile collab_only" -ForegroundColor Yellow
  }
} catch {
  Write-Host "[FAIL] Invalid JSON in $extJson" -ForegroundColor Red
  $Failed++
}

# 4. Check live Hub /healthz
try {
  $health = Invoke-RestMethod -Uri "http://127.0.0.1:3880/healthz" -TimeoutSec 3
  if ($health.ok) {
    Write-Host "[OK] AgentBridge Hub online (bootId=$($health.bootId))" -ForegroundColor Green
  } else {
    Write-Host "[FAIL] AgentBridge Hub returned unhealthy status" -ForegroundColor Red
    $Failed++
  }
} catch {
  Write-Host "[FAIL] AgentBridge Hub not reachable at http://127.0.0.1:3880/healthz" -ForegroundColor Red
  $Failed++
}

if ($Failed -gt 0) {
  Write-Host "Readiness check FAILED ($Failed issue(s))." -ForegroundColor Red
  exit 1
}
Write-Host "All checks PASSED." -ForegroundColor Green
exit 0
