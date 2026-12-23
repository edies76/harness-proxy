$ErrorActionPreference = 'SilentlyContinue'
$dir = $PSScriptRoot
$statusUrl = "http://127.0.0.1:3090/__api/status"
$uiUrl = "http://127.0.0.1:3090/__ui"

function Test-Proxy {
  try {
    $r = Invoke-WebRequest -Uri $statusUrl -TimeoutSec 2 -UseBasicParsing
    return ($r.StatusCode -eq 200)
  } catch { return $false }
}

if (-not (Test-Proxy)) {
  $node = (Get-Command node).Source
  if (-not $node) { $node = "C:\Program Files\nodejs\node.exe" }
  Start-Process -FilePath $node -ArgumentList "unified-proxy.js" -WorkingDirectory $dir -WindowStyle Hidden -RedirectStandardOutput "$dir\unified-proxy.out.log" -RedirectStandardError "$dir\unified-proxy.err.log"
  for ($i = 0; $i -lt 24; $i++) {
    Start-Sleep -Milliseconds 250
    if (Test-Proxy) { break }
  }
}

$edgePaths = @(
  "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
)
$chromePaths = @(
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
  "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
)

$browser = $null
foreach ($p in ($edgePaths + $chromePaths)) {
  if ($p -and (Test-Path $p)) { $browser = $p; break }
}

if ($browser) {
  Start-Process -FilePath $browser -ArgumentList @("--app=$uiUrl", "--window-size=1140,780")
} else {
  Start-Process $uiUrl
}
